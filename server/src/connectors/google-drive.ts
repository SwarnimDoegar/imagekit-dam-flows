import { contains, defineConnector, fileRef, SAMPLES, succeeds } from './kit'

const FOLDER = '{{steps.folder.output.id}}'
const FILE = '{{steps.file.output.id}}'

export default defineConnector({
  piece: 'google-drive',
  note: 'Needs a Google service account (or ImageKit\'s Google OAuth app) and a test folder shared with it, given as testData.folderId in the test credentials.',
  actions: [
    'drive_create_folder',
    'drive_upload_file',
    'drive_upload_from_url',
    'drive_create_file_from_text',
    'drive_get_file',
    'drive_list_files',
    'drive_search_files',
    'drive_download_file',
    'drive_export_workspace_file',
    'drive_copy_file',
    'drive_move_file',
    'drive_update_file_metadata',
    'drive_replace_file_content',
    'drive_save_file_as_pdf',
    'drive_trash_file',
    'drive_untrash_file',
    'drive_delete_file',
    'drive_share_file',
    'drive_set_public_access',
    'drive_list_permissions',
    'drive_update_permission',
    'drive_remove_permission',
  ],
  tests: [
    { action: 'drive_create_folder', input: { folder_name: 'dam-flows-contract-{{trigger.run}}', parent_folder_id: '{{trigger.testData.folderId}}' }, check: contains('"id"'), saveAs: 'folder' },
    { action: 'drive_upload_from_url', input: { source_url: SAMPLES.image, file_name: 'contract-shoe.jpg', parent_folder_id: FOLDER }, check: contains('"id"'), saveAs: 'file' },
    { action: 'drive_get_file', input: { file_id: FILE }, check: contains('contract-shoe.jpg') },
    { action: 'drive_update_file_metadata', input: { file_id: FILE, name: 'contract-renamed.jpg' }, check: contains('contract-renamed.jpg') },
    { action: 'drive_search_files', input: { query_term: 'name', operator: 'contains', value: 'contract-renamed', type: 'file', parent_folder_id: FOLDER }, check: contains('contract-renamed.jpg') },
    { action: 'drive_list_files', input: { folder_id: FOLDER }, check: contains('contract-renamed.jpg') },
    { action: 'drive_download_file', input: { file_id: FILE }, check: fileRef },
    { action: 'drive_copy_file', input: { file_id: FILE, name: 'contract-copy.jpg', folder_id: FOLDER }, check: contains('contract-copy.jpg') },
    { action: 'drive_create_file_from_text', input: { file_name: 'contract-notes.txt', text: 'hello drive', content_type: 'plain/text', parent_folder_id: FOLDER }, check: contains('"id"') },
    { action: 'drive_list_permissions', input: { file_id: FILE }, check: contains('permissions') },
    { action: 'drive_trash_file', input: { file_id: FILE }, check: contains('"trashed":true') },
    { action: 'drive_untrash_file', input: { file_id: FILE }, check: succeeds },
    { action: 'drive_delete_file', input: { file_id: FOLDER }, check: succeeds },
  ],
})
