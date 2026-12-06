import type { Attachment } from './adapter.ts'

export function attachmentText({ name, bytes }: Attachment) {
  return 'Attached UTF-8 file ' + JSON.stringify(name) + '\n' + bytes.toString('utf8')
}

export function imageMime(type: string) {
  switch (type) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/gif':
    case 'image/webp': return type
  }
}
