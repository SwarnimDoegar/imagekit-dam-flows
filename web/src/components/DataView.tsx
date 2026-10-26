import { useEffect, useState } from 'react'
import { fileUrl } from '../api'

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|svg)(\?|$)/i

function FileValue({ refValue }: { refValue: string }) {
  const [url, setUrl] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let revoked: string | null = null
    fetch(fileUrl(refValue), { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.blob() : Promise.reject(new Error(String(response.status)))))
      .then((blob) => {
        revoked = URL.createObjectURL(blob)
        setUrl(revoked)
      })
      .catch(() => setFailed(true))
    return () => {
      if (revoked) URL.revokeObjectURL(revoked)
    }
  }, [refValue])
  const name = refValue.split('/').pop()
  if (failed) return <span className="muted">File {name} (could not be loaded)</span>
  return (
    <div className="file-value">
      {url && IMAGE.test(refValue) ? <img src={url} alt={name} /> : null}
      {url ? (
        <a href={url} download={name} target="_blank" rel="noreferrer">
          Open {name}
        </a>
      ) : (
        <span className="muted">Loading {name}…</span>
      )}
    </div>
  )
}

function Scalar({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="muted">empty</span>
  if (typeof value === 'boolean') return <span>{value ? 'Yes' : 'No'}</span>
  if (typeof value === 'string') {
    if (value.startsWith('s3://')) return <FileValue refValue={value} />
    if (/^https?:\/\//.test(value) && IMAGE.test(value)) {
      return (
        <div className="file-value">
          <img src={value} alt="" />
          <a href={value} target="_blank" rel="noreferrer">
            {value}
          </a>
        </div>
      )
    }
    return <span className="scalar-text">{value}</span>
  }
  return <span>{String(value)}</span>
}

function isRecordList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === 'object' && !Array.isArray(item))
}

export function DataView({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value === null || typeof value !== 'object') return <Scalar value={value} />
  if (isRecordList(value)) {
    const columns = Array.from(new Set(value.flatMap((row) => Object.keys(row)))).slice(0, 12)
    return (
      <div className="table-scroll">
        <table className="data-table">
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column}>{column}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {value.slice(0, 50).map((row, index) => (
              <tr key={index}>
                {columns.map((column) => (
                  <td key={column}>{row[column] !== null && typeof row[column] === 'object' ? <DataView value={row[column]} depth={depth + 1} /> : <Scalar value={row[column]} />}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {value.length > 50 ? <div className="muted">Showing 50 of {value.length} rows</div> : null}
      </div>
    )
  }
  if (Array.isArray(value)) {
    return (
      <ol className="data-list">
        {value.slice(0, 50).map((item, index) => (
          <li key={index}>
            <DataView value={item} depth={depth + 1} />
          </li>
        ))}
      </ol>
    )
  }
  const entries = Object.entries(value as Record<string, unknown>)
  return (
    <dl className="data-fields">
      {entries.slice(0, 60).map(([key, item]) => (
        <div key={key} className="data-field">
          <dt>{key}</dt>
          <dd>{depth > 3 && item && typeof item === 'object' ? <span className="muted">…</span> : <DataView value={item} depth={depth + 1} />}</dd>
        </div>
      ))}
    </dl>
  )
}
