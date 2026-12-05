const label = document.getElementById('label')
const content = document.getElementById('content')
const tags = new Set([
  'h1', 'h2', 'h3', 'p', 'div', 'span', 'strong', 'em', 'code', 'pre', 'br', 'blockquote',
  'ul', 'ol', 'li', 'table', 'caption', 'thead', 'tbody', 'tr', 'td', 'th',
])

function projectPreview(source, target) {
  for (const node of source.childNodes) {
    if (node.nodeType === Node.TEXT_NODE) {
      target.append(node.textContent)
    } else if (tags.has(node.localName)) {
      const element = document.createElement(node.localName)
      projectPreview(node, element)
      target.append(element)
    }
  }
}

connectFrame((data) => {
  label.textContent = typeof data?.title === 'string' ? data.title : '網頁預覽卡片'
  if (typeof data?.html === 'string') {
    // Template contents stay inert. Copy only known HTML elements and plain text, without attributes.
    const template = document.createElement('template')
    template.innerHTML = data.html
    projectPreview(template.content, content)
  } else {
    content.textContent = typeof data?.text === 'string' ? data.text : ''
  }
})
