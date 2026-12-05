const label = document.getElementById('label')
const content = document.getElementById('content')

connectFrame((data) => {
  const text = typeof data?.text === 'string' ? data.text : ''
  const first = text.split(/\r?\n|\r/).map((line) => line.trim()).find(Boolean) ?? ''
  const graphemes = Array.from(new Intl.Segmenter().segment(first), ({ segment }) => segment)
  label.textContent = graphemes.length > 14 ? graphemes.slice(0, 13).join('') + '…' : first || '釘選'
  content.textContent = text
})
