import { useEffect, useRef, useState } from 'react'

export function createSaveQueue() {
  let tail = Promise.resolve()
  return {
    wait: () => tail,
    write(action: () => Promise<void>) {
      const result = tail.then(action)
      tail = result.catch(() => {})
      return result
    },
  }
}

export function useAutoSave(queue: ReturnType<typeof createSaveQueue>) {
  const pending = useRef<() => Promise<void>>(undefined)
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const running = useRef<Promise<void>>(undefined)
  const live = useRef(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  function flush() {
    clearTimeout(timer.current)
    const action = pending.current
    if (!action) return running.current ?? queue.wait()
    pending.current = undefined
    if (live.current) {
      setSaving(true)
      setError('')
    }
    const result = queue.write(action).catch((error: Error) => {
      pending.current ??= action
      if (live.current) setError(error.message)
      throw error
    }).finally(() => {
      if (running.current === result) {
        running.current = undefined
        if (live.current) setSaving(false)
      }
    })
    running.current = result
    return result
  }
  const flushQuietly = () => void flush().catch(() => {})
  function schedule(action: () => Promise<void>, immediate = false) {
    pending.current = action
    clearTimeout(timer.current)
    if (immediate) flushQuietly()
    else timer.current = setTimeout(flushQuietly, 600)
  }
  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      flushQuietly()
    }
  }, [])
  return { schedule, flush, flushQuietly, saving, error }
}
