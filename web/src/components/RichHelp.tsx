const INLINE = /(\*\*[^*]+\*\*|\[[^\]]+\]\([^)\s]+\)|`[^`]+`)/g

function inline(text: string, keyPrefix: string) {
  return text.split(INLINE).map((part, index) => {
    const key = `${keyPrefix}-${index}`
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={key}>{part.slice(2, -2)}</strong>
    if (/^`[^`]+`$/.test(part)) return <code key={key}>{part.slice(1, -1)}</code>
    const link = part.match(/^\[([^\]]+)\]\(([^)\s]+)\)$/)
    if (link && /^https:\/\//.test(link[2])) {
      return (
        <a key={key} href={link[2]} target="_blank" rel="noreferrer">
          {link[1]}
        </a>
      )
    }
    return part
  })
}

export function RichHelp({ text }: { text: string }) {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean)
  return (
    <div className="rich-help">
      {lines.map((line, index) => {
        const item = line.match(/^(\d+\.|[-*])\s+(.*)$/)
        return item ? (
          <div key={index} className="rich-help-item">
            <span className="rich-help-marker">{/\d/.test(item[1]) ? item[1] : '•'}</span>
            <span>{inline(item[2], String(index))}</span>
          </div>
        ) : (
          <p key={index}>{inline(line, String(index))}</p>
        )
      })}
    </div>
  )
}
