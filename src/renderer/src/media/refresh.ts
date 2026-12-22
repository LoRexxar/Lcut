// 连续进度通知只补一次最新查询，旧请求完成前不再开始相同查询。
export function coalescedRefresh(run: () => Promise<void>, delay = 100) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pending = false, running = false, stopped = false
  async function flush() {
    timer = undefined
    if (stopped || running || !pending) return
    pending = false
    running = true
    try { await run() } finally {
      running = false
      if (pending && !stopped) timer = setTimeout(flush, delay)
    }
  }
  return {
    request(now = false) {
      pending = true
      if (stopped || running) return
      if (now) { clearTimeout(timer); void flush() }
      else timer ??= setTimeout(flush, delay)
    },
    stop() { stopped = true; clearTimeout(timer) },
  }
}
