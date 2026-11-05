'use client'
import { useCallback, useEffect, useRef, useState, type PointerEvent, type ReactNode, type WheelEvent } from 'react'

interface Measure { overflow: boolean; left: boolean; right: boolean }
const NONE: Measure = { overflow: false, left: false, right: false }
/** The thumb never gets smaller than this, however wide the table is: it has to stay easy to grab. */
const MIN_THUMB = 48

/**
 * Sideways scrolling for a wide table.
 *
 * A table's own scrollbar sits at the bottom of the table. On a long list that
 * is far below the screen, so reaching the columns on the right meant
 * scrolling to the end of the page first (Build One, 5 Nov 2026).
 *
 * This keeps a scrollbar pinned to the bottom of the window for as long as the
 * table runs past it, moving in step with the table, and shades the side that
 * has more columns. When the table fits, nothing is added.
 *
 * The pinned bar is drawn here (a track and a thumb), not a browser scrollbar:
 * Firefox, and Macs set to "show scroll bars when scrolling", hide theirs
 * until the pointer is over them, which would leave an empty strip.
 * The styles are in globals.css (.scroll-x-bar, .scroll-x-thumb, .scroll-x-hide).
 */
export default function ScrollX({ children, className }: { children: ReactNode; className?: string }) {
  const scroller = useRef<HTMLDivElement>(null)
  const track = useRef<HTMLDivElement>(null)
  const thumb = useRef<HTMLDivElement>(null)
  const drag = useRef<{ startX: number; startScroll: number } | null>(null)
  const [m, setM] = useState<Measure>(NONE)

  /** Size and place the thumb from where the table is. Written straight to the element: this runs on every scroll event. */
  const place = useCallback(() => {
    const el = scroller.current
    const tr = track.current
    const th = thumb.current
    if (!el || !tr || !th) return
    const range = el.scrollWidth - el.clientWidth
    const trackW = tr.clientWidth
    if (range <= 0 || trackW <= 0) return
    const w = Math.min(trackW, Math.max(MIN_THUMB, Math.round((el.clientWidth / el.scrollWidth) * trackW)))
    const x = Math.round((Math.min(range, Math.max(0, el.scrollLeft)) / range) * (trackW - w))
    th.style.width = `${w}px`
    th.style.transform = `translateX(${x}px)`
  }, [])

  const measure = useCallback(() => {
    const el = scroller.current
    if (!el) return
    const overflow = el.scrollWidth - el.clientWidth > 1
    const next: Measure = {
      overflow,
      left: overflow && el.scrollLeft > 1,
      right: overflow && el.scrollLeft + el.clientWidth < el.scrollWidth - 1,
    }
    setM((prev) => (prev.overflow === next.overflow && prev.left === next.left && prev.right === next.right ? prev : next))
    place()
  }, [place])

  useEffect(() => {
    const el = scroller.current
    if (!el) return
    measure()
    // The table's width changes with the window, the sidebar and the rows shown.
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    if (el.firstElementChild) ro.observe(el.firstElementChild)
    return () => ro.disconnect()
  }, [measure])

  // The bar is only in the page once the table is known to overflow: place its thumb then.
  useEffect(() => { if (m.overflow) place() }, [m.overflow, place])

  // ── Dragging the thumb ─────────────────────────────────────────────────────
  const onThumbDown = (e: PointerEvent<HTMLDivElement>) => {
    const el = scroller.current
    if (!el || e.button !== 0) return
    e.preventDefault() // no text selection while dragging
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.classList.add('is-dragging')
    drag.current = { startX: e.clientX, startScroll: el.scrollLeft }
  }
  const onThumbMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current
    const el = scroller.current
    const tr = track.current
    if (!d || !el || !tr) return
    // The button is no longer down (its release was missed): this is a hover, not a drag.
    if (!(e.buttons & 1)) { onThumbUp(e); return }
    const free = tr.clientWidth - e.currentTarget.offsetWidth
    if (free <= 0) return
    el.scrollLeft = d.startScroll + ((e.clientX - d.startX) / free) * (el.scrollWidth - el.clientWidth)
  }
  const onThumbUp = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = null
    e.currentTarget.classList.remove('is-dragging')
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  // A click on the track beside the thumb brings the thumb's middle to the pointer.
  const onTrackDown = (e: PointerEvent<HTMLDivElement>) => {
    const el = scroller.current
    const tr = track.current
    const th = thumb.current
    if (!el || !tr || !th || e.button !== 0 || e.target === th) return
    const free = tr.clientWidth - th.offsetWidth
    if (free <= 0) return
    const x = e.clientX - tr.getBoundingClientRect().left - th.offsetWidth / 2
    el.scrollLeft = (Math.min(free, Math.max(0, x)) / free) * (el.scrollWidth - el.clientWidth)
  }

  // A sideways wheel (trackpad swipe, tilt wheel, Shift + wheel) over the bar
  // scrolls the table. An up/down wheel is left alone: it scrolls the page.
  const onBarWheel = (e: WheelEvent<HTMLDivElement>) => {
    const el = scroller.current
    if (el && Math.abs(e.deltaX) > Math.abs(e.deltaY)) el.scrollLeft += e.deltaX
  }

  return (
    <div className={`relative${className ? ` ${className}` : ''}`}>
      <div ref={scroller} onScroll={measure} className={`overflow-x-auto${m.overflow ? ' scroll-x-hide' : ''}`} data-scroll-x="table">
        {children}
      </div>
      {m.overflow && (
        <>
          <div aria-hidden="true" className={`scroll-x-shade scroll-x-shade-left${m.left ? ' is-on' : ''}`} />
          <div aria-hidden="true" className={`scroll-x-shade scroll-x-shade-right${m.right ? ' is-on' : ''}`} />
          <div className="scroll-x-bar" aria-hidden="true" onWheel={onBarWheel} data-scroll-x="bar">
            <div ref={track} className="scroll-x-track" onPointerDown={onTrackDown}>
              <div
                ref={thumb}
                className="scroll-x-thumb"
                onPointerDown={onThumbDown}
                onPointerMove={onThumbMove}
                onPointerUp={onThumbUp}
                onPointerCancel={onThumbUp}
                onLostPointerCapture={onThumbUp}
                data-scroll-x="thumb"
              />
            </div>
          </div>
        </>
      )}
    </div>
  )
}
