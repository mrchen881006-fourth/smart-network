(() => {
  const addr = 'TVi9di5dPZQySo37uLqEpRuABu13Cia2Ww'
  const toast = document.querySelector('.toast')
  let timer
  function show(text) {
    if (!toast) return
    toast.textContent = text
    toast.classList.add('show')
    clearTimeout(timer)
    timer = setTimeout(() => toast.classList.remove('show'), 2400)
  }
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(addr)
        else {
          const ta = document.createElement('textarea'); ta.value = addr; ta.style.position = 'fixed'; ta.style.opacity = '0'
          document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove()
        }
        const old = btn.textContent; btn.textContent = '已复制 ✓'; show('已复制 TRON 地址：' + addr)
        setTimeout(() => { btn.textContent = old }, 1800)
      } catch { show('复制失败，请手动选择地址复制') }
    })
  })
})()
