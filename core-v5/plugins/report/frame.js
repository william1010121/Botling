const label = document.getElementById('label')
const content = document.getElementById('content')

connectFrame((data) => {
  label.textContent = typeof data?.title === 'string' ? data.title : '報告'
  content.textContent = typeof data?.summary === 'string' ? data.summary : ''
})
