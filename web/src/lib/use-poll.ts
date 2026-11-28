import { useCallback, useEffect, useRef, useState } from "react"

/**
 * Loads `load` now and every `ms` while the page is visible. A tab left open in the background
 * must not keep the on-demand stack up (#105), so a hidden page asks for nothing.
 */
export function usePoll<T>(load: () => Promise<T>, ms = 5000): { data: T | null; error: string | null; refresh: () => Promise<void> } {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const latest = useRef(load)
  latest.current = load

  const refresh = useCallback(async () => {
    try {
      setData(await latest.current())
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }, [])

  useEffect(() => {
    void refresh()
    if (ms <= 0) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh()
    }, ms)
    const onVisible = () => {
      if (document.visibilityState === "visible") void refresh()
    }
    document.addEventListener("visibilitychange", onVisible)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisible)
    }
  }, [refresh, ms])

  return { data, error, refresh }
}
