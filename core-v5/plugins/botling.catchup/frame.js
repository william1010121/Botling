const label = document.getElementById('label')
const content = document.getElementById('content')

connectFrame((data) => {
  const bullets = Array.isArray(data?.bullets) ? data.bullets.filter((item) => typeof item === 'string') : []
  label.textContent = '聊天摘要'
  for (const bullet of bullets) {
    const row = document.createElement('li')
    row.textContent = bullet
    content.append(row)
  }
})
