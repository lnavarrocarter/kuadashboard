/** The person's document viewer (DocumentViewer.vue): cells, CSV and JSON of DynamoDB items and Firestore documents. */

/** A top-level value as the text of its cell. */
export function cellText(value) {
  if (value === undefined) return ''
  if (value === null) return 'null'
  if (typeof value !== 'object') return String(value)
  if (typeof value.$timestamp === 'string') return value.$timestamp
  return JSON.stringify(value)
}

const csvField = text => (/[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text)
export function toCsv(columns, documents) {
  const names = columns.map(column => column.name)
  return [['id', ...names], ...documents.map(doc => [doc.path || doc.id, ...names.map(name => (doc.fields[name] === null ? '' : cellText(doc.fields[name])))])]
    .map(row => row.map(csvField).join(',')).join('\n')
}

/** Pretty JSON as [{ text, kind }] for highlighting: key, string, number, word or ''. */
export function jsonParts(value) {
  const text = JSON.stringify(value, null, 2)
  const parts = []
  let at = 0
  for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|true|false|null/g)) {
    if (match.index > at) parts.push({ text: text.slice(at, match.index), kind: '' })
    parts.push({ text: match[0], kind: match[1] ? 'key' : match[0][0] === '"' ? 'string' : /[\d-]/.test(match[0][0]) ? 'number' : 'word' })
    at = match.index + match[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at), kind: '' })
  return parts
}

/** A column as a field path: one whose name has a dot is one quoted name, not a nested field. */
export const columnPath = (name, mode) => (mode === 'native' && name.includes('.') ? `\`${name.replace(/[\\`]/g, '\\$&')}\`` : name)
