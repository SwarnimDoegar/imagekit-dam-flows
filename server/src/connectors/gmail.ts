import { defineConnector } from './kit'

export default defineConnector({
  piece: 'gmail',
  note: "Needs ImageKit's Google OAuth app and a test Google account. Customers sign in with their own Google account.",
  actions: [
    'send_email',
    'reply_to_email',
    'create_draft_reply',
    'gmail_get_mail',
    'gmail_search_mail',
    'gmail_create_label',
    'gmail_add_label_to_email',
    'gmail_remove_label_from_email',
    'gmail_archive_email',
  ],
})
