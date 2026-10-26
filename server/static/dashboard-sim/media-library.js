const root = document.getElementById('media-app')
const state = { files: [], automations: [], selected: new Set(), message: null, menuOpen: false }
const EVENTS = [
  'file.created',
  'file.updated',
  'file.deleted',
  'file-version.created',
  'file-version.deleted',
  'upload.pre-transform.success',
  'upload.pre-transform.error',
  'upload.post-transform.success',
  'upload.post-transform.error',
  'video.transformation.accepted',
  'video.transformation.ready',
  'video.transformation.error',
]

const h = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue
    if (key.startsWith('on')) node.addEventListener(key.slice(2).toLowerCase(), value)
    else if (key === 'className') node.className = value
    else node.setAttribute(key, value === true ? '' : value)
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue
    node.append(child instanceof Node ? child : document.createTextNode(String(child)))
  }
  return node
}

async function call(method, url, body) {
  const response = await fetch(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  const data = text ? JSON.parse(text) : undefined
  if (!response.ok) throw new Error((data && data.error) || `HTTP ${response.status}`)
  return data
}

const media = (method, path, body) => call(method, `/media/api${path}`, body)
const flows = (method, path, body) => call(method, `/dam-flows/api${path}`, body)

const parseTags = (text) => text.split(',').map((tag) => tag.trim()).filter(Boolean)
const parseMetadata = (text) =>
  Object.fromEntries(
    text
      .split('\n')
      .map((line) => line.split('='))
      .filter((parts) => parts.length >= 2 && parts[0].trim())
      .map(([key, ...rest]) => [key.trim(), rest.join('=').trim()]),
  )
const metadataText = (metadata) => Object.entries(metadata || {}).map(([key, value]) => `${key}=${value}`).join('\n')

async function load() {
  try {
    const [files, automations] = await Promise.all([media('GET', '/v1/files'), flows('GET', '/v1/automations')])
    state.files = files
    state.automations = automations
    for (const id of [...state.selected]) if (!files.some((file) => file.fileId === id)) state.selected.delete(id)
  } catch (error) {
    state.message = { kind: 'error', text: error.message }
  }
  render()
}

function dialog(title, body, actions) {
  const overlay = h('div', { className: 'overlay', onMousedown: (event) => event.target === overlay && overlay.remove() })
  const close = () => overlay.remove()
  overlay.append(h('div', { className: 'dialog', role: 'dialog', 'aria-modal': 'true' }, h('div', { className: 'dialog-head' }, title), h('div', { className: 'dialog-body' }, body), h('div', { className: 'dialog-foot' }, actions(close))))
  document.body.append(overlay)
  overlay.querySelector('input, select, textarea')?.focus()
  return close
}

const field = (label, input, help) => h('label', {}, label, input, help ? h('div', { className: 'help' }, help) : null)

function uploadDialog() {
  const url = h('input', { value: 'https://ik.imagekit.io/demo/default-image.jpg' })
  const path = h('input', { value: '/products/new-photo.jpg' })
  const tags = h('input', { placeholder: 'sale, summer' })
  const metadata = h('textarea', { placeholder: 'status=ready' })
  dialog('Upload file', [field('File URL', url, 'The simulator stores the link; nothing is downloaded.'), field('Path', path), field('Tags', tags, 'Comma separated'), field('Custom metadata', metadata, 'One per line, name=value')], (close) => [
    h('button', { className: 'btn', onClick: close }, 'Cancel'),
    h('button', {
      className: 'btn btn-primary',
      onClick: async () => {
        try {
          await media('POST', '/v1/files', { url: url.value, filePath: path.value, tags: parseTags(tags.value), customMetadata: parseMetadata(metadata.value) })
          state.message = { kind: 'success', text: `Uploaded ${path.value}` }
          close()
          await load()
        } catch (error) {
          alertIn(close, error)
        }
      },
    }, 'Upload'),
  ])
}

function alertIn(close, error) {
  const body = document.querySelector('.dialog-body')
  body?.querySelector('.alert')?.remove()
  body?.prepend(h('div', { className: 'alert alert-error' }, error.message))
}

function editDialog(file) {
  const path = h('input', { value: file.filePath })
  const tags = h('input', { value: file.tags.join(', ') })
  const metadata = h('textarea', {}, metadataText(file.customMetadata))
  dialog(`Edit ${file.name}`, [field('Path', path, 'Change the folder to move the file'), field('Tags', tags, 'Comma separated'), field('Custom metadata', metadata, 'One per line, name=value. Remove a line to clear it.')], (close) => [
    h('button', { className: 'btn', onClick: close }, 'Cancel'),
    h('button', {
      className: 'btn btn-primary',
      onClick: async () => {
        try {
          const nextMetadata = parseMetadata(metadata.value)
          for (const key of Object.keys(file.customMetadata || {})) if (!(key in nextMetadata)) nextMetadata[key] = null
          await media('PATCH', `/v1/files/${file.fileId}`, { filePath: path.value, tags: parseTags(tags.value), customMetadata: nextMetadata })
          state.message = { kind: 'success', text: `Saved ${file.name}` }
          close()
          await load()
        } catch (error) {
          alertIn(close, error)
        }
      },
    }, 'Save'),
  ])
}

function eventDialog() {
  const type = h('select', {}, EVENTS.map((event) => h('option', { value: event }, event)))
  const data = h('textarea', { placeholder: 'status=ready' })
  const selected = state.files.filter((file) => state.selected.has(file.fileId))
  dialog('Send an ImageKit event', [field('Event', type), field('Extra data', data, 'One per line, name=value'), h('div', { className: 'help' }, selected.length ? `About file: ${selected[0].name}` : 'Select a file first to attach it to the event.')], (close) => [
    h('button', { className: 'btn', onClick: close }, 'Cancel'),
    h('button', {
      className: 'btn btn-primary',
      onClick: async () => {
        try {
          await media('POST', '/v1/events', { type: type.value, fileId: selected[0]?.fileId, data: parseMetadata(data.value) })
          state.message = { kind: 'success', text: `Sent ${type.value}` }
          close()
          render()
        } catch (error) {
          alertIn(close, error)
        }
      },
    }, 'Send'),
  ])
}

function runDialog(automation) {
  const fileIds = [...state.selected]
  const inputs = automation.trigger.inputs || []
  const controls = inputs.map((input) => {
    const control =
      input.type === 'yesno'
        ? h('input', { type: 'checkbox' })
        : h('input', { type: input.type === 'number' ? 'number' : 'text', placeholder: input.type === 'folder' ? '/products/' : '' })
    return { input, control }
  })
  const summary = automation.trigger.batch ? `All ${fileIds.length} selected files go to one run.` : `One run per selected file (${fileIds.length}).`
  dialog(`Run "${automation.name}"`, [h('p', { className: 'muted' }, summary), ...controls.map(({ input, control }) => field(`${input.label}${input.required ? ' *' : ''}`, control))], (close) => [
    h('button', { className: 'btn', onClick: close }, 'Cancel'),
    h('button', {
      className: 'btn btn-primary',
      onClick: async () => {
        const values = Object.fromEntries(controls.map(({ input, control }) => [input.key, input.type === 'yesno' ? control.checked : control.value]))
        try {
          const result = await flows('POST', `/v1/flows/${automation.id}/run`, { fileIds, inputs: values })
          state.message = { kind: 'success', text: `Started ${result.runIds.length} run${result.runIds.length === 1 ? '' : 's'} of "${automation.name}".`, link: `/dam-flows?open=/runs?flowId=${automation.id}` }
          close()
          render()
        } catch (error) {
          alertIn(close, error)
        }
      },
    }, 'Run'),
  ])
}

function render() {
  root.replaceChildren()
  const selectedCount = state.selected.size
  const menu = h(
    'div',
    { className: 'menu' },
    h('button', { className: 'btn btn-outline', disabled: selectedCount === 0, onClick: () => ((state.menuOpen = !state.menuOpen), render()) }, `Run automation${selectedCount ? ` (${selectedCount})` : ''} ▾`),
    state.menuOpen && selectedCount
      ? h(
          'div',
          { className: 'menu-list' },
          state.automations.length
            ? state.automations.map((automation) => h('button', { onClick: () => ((state.menuOpen = false), render(), runDialog(automation)) }, automation.name))
            : h('div', { className: 'menu-empty' }, 'No flows use "Run from the Media Library" yet.'),
        )
      : null,
  )
  root.append(
    h('div', { className: 'page-head' }, h('h1', {}, 'Media Library'), h('span', { className: 'spacer' }), h('button', { className: 'btn', onClick: eventDialog }, 'Send event'), menu, h('button', { className: 'btn btn-primary', onClick: uploadDialog }, 'Upload file')),
  )
  if (state.message) {
    root.append(
      h('div', { className: `alert alert-${state.message.kind}` }, state.message.text, ' ', state.message.link ? h('a', { href: state.message.link }, 'See runs') : null),
    )
  }
  const allSelected = state.files.length > 0 && state.files.every((file) => state.selected.has(file.fileId))
  const table = h(
    'table',
    { className: 'table' },
    h(
      'thead',
      {},
      h(
        'tr',
        {},
        h('th', {}, h('input', { type: 'checkbox', checked: allSelected, onChange: (event) => (state.files.forEach((file) => (event.target.checked ? state.selected.add(file.fileId) : state.selected.delete(file.fileId))), render()) })),
        h('th', {}, ''),
        h('th', {}, 'Name'),
        h('th', {}, 'Tags'),
        h('th', {}, 'Custom metadata'),
        h('th', {}, 'Uploaded'),
        h('th', {}, ''),
      ),
    ),
    h(
      'tbody',
      {},
      state.files.length === 0 ? h('tr', {}, h('td', { colspan: '7', className: 'muted' }, 'No files yet. Upload one to trigger flows.')) : null,
      state.files.map((file) =>
        h(
          'tr',
          { className: state.selected.has(file.fileId) ? 'is-selected' : '' },
          h('td', {}, h('input', { type: 'checkbox', checked: state.selected.has(file.fileId), onChange: (event) => (event.target.checked ? state.selected.add(file.fileId) : state.selected.delete(file.fileId), render()) })),
          h('td', {}, file.fileType === 'image' ? h('img', { className: 'thumb', src: `${file.url}${file.url.includes('?') ? '&' : '?'}tr=w-96,h-96`, alt: '' }) : h('div', { className: 'thumb' })),
          h('td', {}, h('div', {}, file.name), h('div', { className: 'kv' }, file.filePath)),
          h('td', {}, file.tags.map((tag) => h('span', { className: 'tag' }, tag))),
          h('td', {}, Object.entries(file.customMetadata || {}).map(([key, value]) => h('div', { className: 'kv' }, `${key}: ${value}`))),
          h('td', { className: 'kv' }, new Date(file.createdAt).toLocaleString()),
          h(
            'td',
            {},
            h('button', { className: 'btn btn-link', onClick: () => editDialog(file) }, 'Edit'),
            ' ',
            h('button', {
              className: 'btn btn-link',
              onClick: async () => {
                await media('DELETE', `/v1/files/${file.fileId}`)
                state.message = { kind: 'success', text: `Deleted ${file.name}` }
                await load()
              },
            }, 'Delete'),
          ),
        ),
      ),
    ),
  )
  root.append(table)
}

document.addEventListener('click', (event) => {
  if (state.menuOpen && !event.target.closest('.menu')) {
    state.menuOpen = false
    render()
  }
})

render()
void load()
