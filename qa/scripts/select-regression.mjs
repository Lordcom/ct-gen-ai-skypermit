// Picks Postman folders to run for the files changed in a PR.
//
//   node qa/scripts/select-regression.mjs [--collection collection.json] [--md by-script.md] < changed.txt > by-script.txt
//
// stdout   — folder names only, one per line (consumed by the Postman CLI step).
// --catalog — markdown catalog of ALL test cases in the collection, with method and
//            path of every step (context for the LLM test-recommendations step).
// --md     — markdown summary for the PR comment: what each folder checks, which
//            changed files selected it and why, the test cases inside it, and
//            changed files that the map does not cover.
// --collection — Postman collection JSON (API response or plain export); used to
//            list the test cases of every selected folder. Optional.
import { readFileSync, writeFileSync, existsSync } from 'node:fs'

const args = process.argv.slice(2)
const arg = (name) => {
  const i = args.indexOf(name)
  return i === -1 ? undefined : args[i + 1]
}

const map = JSON.parse(readFileSync('qa/regression-map.json', 'utf8'))
const changed = readFileSync(0, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
const allFolders = Object.keys(map.folders)

// ---- glob matching: `**` = any path, `*` = any chars except `/` ----
const globToRegex = (glob) =>
  new RegExp(
    '^' +
      glob
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\u0000/g, '.*') +
      '$',
  )
const matches = (file, pattern) => file === pattern || globToRegex(pattern).test(file)
const matchesAny = (file, patterns = []) => patterns.some((p) => matches(file, p))

// ---- select folders ----
const selected = new Map() // folder -> [{ file, why }]
const unmapped = []

for (const file of changed) {
  const entries = Object.entries(map.files).filter(([pattern]) => matches(file, pattern))
  if (entries.length === 0) {
    if (matchesAny(file, map.watch) && !matchesAny(file, map.ignore)) unmapped.push(file)
    continue
  }
  for (const [, { folders, why }] of entries) {
    for (const folder of folders === '*' ? allFolders : folders) {
      if (!selected.has(folder)) selected.set(folder, [])
      selected.get(folder).push({ file, why })
    }
  }
}

// folders are numbered, so alphabetical = collection order
const ordered = [...selected.keys()].sort((a, b) => a.localeCompare(b))
if (ordered.length) console.log(ordered.join('\n'))

// ---- markdown outputs ----
const mdPath = arg('--md')
const catalogPath = arg('--catalog')
if (!mdPath && !catalogPath) process.exit(0)

const collectionPath = arg('--collection')
let collection
if (collectionPath && existsSync(collectionPath)) {
  const raw = JSON.parse(readFileSync(collectionPath, 'utf8'))
  collection = raw.collection ?? raw
}

const descText = (d) => (typeof d === 'string' ? d : d?.content ?? '').trim()
const flatten = (items = []) => items.flatMap((i) => (i.item ? flatten(i.item) : [i]))
const assertions = (req) =>
  (req.event ?? [])
    .filter((e) => e.listen === 'test')
    .flatMap((e) => [].concat(e.script?.exec ?? []).join('\n').match(/pm\.test\(\s*['"`]([^'"`]+)/g) ?? [])
    .map((m) => m.replace(/^pm\.test\(\s*['"`]/, ''))

// Group requests "API-OP-008.1: Create draft", "API-OP-008.1: Validate", ... into one test case.
// Each step shows its expected status; the last step also shows its other checks.
// withRequests adds "[METHOD /path]" to every step.
function testCases(folderName, { withRequests = false } = {}) {
  const folder = collection?.item?.find((f) => f.name === folderName)
  if (!folder) return null
  const cases = new Map()
  for (const req of flatten(folder.item)) {
    const m = req.name.match(/^([A-Z]+-[A-Z]+-[\d.]+):\s*(.+)$/)
    if (!m) continue // PRE:/SETUP: steps are not test cases
    const [, id, step] = m
    const checks = assertions(req)
    const status = checks.find((c) => /^Status \d+/.test(c))?.replace('Status ', '')
    const url = req.request?.url
    const path = (typeof url === 'string' ? url : url?.raw ?? '').replace(/^\{\{baseUrl\}\}/, '')
    const label = withRequests && req.request ? `${step} [${req.request.method} ${path}]` : step
    if (!cases.has(id)) cases.set(id, [])
    cases.get(id).push({ step: label, status, other: checks.filter((c) => !/^Status \d+/.test(c)) })
  }
  return [...cases].map(([id, steps]) => {
    const chain = steps.map((s) => (s.status ? `${s.step} ${s.status}` : s.step)).join(' → ')
    const last = steps.at(-1).other
    return `${id}: ${chain}${last.length ? ` (${last.join(', ')})` : ''}`
  })
}

if (catalogPath) {
  const cat = ['# Існуючі тести Postman-колекції', '']
  // Collection/folder-level scripts generate shared test data (e.g. the flight window),
  // so the LLM needs them to judge which existing tests a change can break.
  const sharedScripts = [
    ...(collection?.event ?? []).map((e) => ['колекція', e]),
    ...(collection?.item ?? []).flatMap((f) => (f.event ?? []).map((e) => [`папка «${f.name}»`, e])),
  ].filter(([, e]) => e.listen === 'prerequest')
  if (sharedScripts.length) {
    cat.push('## Спільні pre-request скрипти (генерують тестові дані)', '')
    for (const [where, e] of sharedScripts) {
      cat.push(`${where}:`, '```js', [].concat(e.script?.exec ?? []).join('\n'), '```', '')
    }
  }
  for (const f of collection?.item ?? []) {
    const cases = testCases(f.name, { withRequests: true })
    if (!cases?.length) continue
    cat.push(`## ${f.name}`, map.folders[f.name] ?? descText(f.description), '')
    for (const c of cases) cat.push(`- ${c}`)
    cat.push('')
  }
  if (!collection) cat.push('_Колекцію не передано (--collection)._')
  writeFileSync(catalogPath, cat.join('\n'))
}
if (!mdPath) process.exit(0)

const md = []
if (ordered.length === 0) {
  md.push('_Змінені файли не зачіпають жодну папку з мапи._')
}
for (const folder of ordered) {
  const description = map.folders[folder] ?? descText(collection?.item?.find((f) => f.name === folder)?.description)
  md.push(`<details><summary><b>${folder}</b> — ${description || 'опису немає'}</summary>`, '')
  md.push('**Чому обрано:**')
  for (const { file, why } of selected.get(folder)) md.push(`- \`${file}\` — ${why}`)
  const cases = testCases(folder)
  if (cases) {
    md.push('', `**Тести в папці (${cases.length}):**`)
    for (const c of cases) md.push(`- ${c}`)
  }
  md.push('', '</details>')
}
if (unmapped.length) {
  md.push('', '⚠️ **Не замаплені файли** (немає в `qa/regression-map.json`, скрипт їх не покрив):')
  for (const f of unmapped) md.push(`- \`${f}\``)
}
writeFileSync(mdPath, md.join('\n') + '\n')
