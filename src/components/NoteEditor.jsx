import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FOLDER_COLORS } from '../api/folders'
import { getNote, summarizeNote, updateNote } from '../api/notes'
import { recognizeLine, ocrLabel, ocrErrorLabel } from '../api/ocr'
import { parseContent, serializeContent } from '../note/content'
import { ensureFont } from '../note/fonts'
import { buildCorrection, correctedStrokeIds, pruneCorrections, removeCorrections, toggleChar } from '../note/correction'
import { canRedo, canUndo, createHistory, push, redo, undo } from '../note/history'
import { deleteStrokes, selectionBBox, setStrokesKind } from '../note/lasso'
import { renderLineToPng } from '../note/lineImage'
import { groupLines, isLineEnd } from '../note/lines'
import { isSummaryStale, pagesToSummarize, renderSummaryPage, summaryLines } from '../note/summary'
import { renderThumbnail } from '../note/thumbnail'
import { tidyPage, untidyPage } from '../note/tidy'
import { HIGHLIGHTER_COLORS, PEN_COLORS, isHighlighter } from '../note/tools'
import { loadToolPrefs, saveToolPrefs } from '../note/toolPrefs'
import { createTouchPan } from '../note/touchPan'
import { clampZoom, zoomAround } from '../note/zoom'
import { DEFAULT_SETTINGS } from '../settings'
import CorrectionBar from './CorrectionBar'
import SettingsDialog from './SettingsDialog'
import { BackIcon, RedoIcon, ShareIcon, SummaryIcon, UndoIcon, ZoomInIcon, ZoomOutIcon } from './Icons'
import NoteCanvas from './NoteCanvas'
import PublishDialog from './PublishDialog'
import SelectionBar from './SelectionBar'
import SummaryPanel from './SummaryPanel'
import ToolPalette from './ToolPalette'
import './NoteEditor.css'

const SAVE_DELAY_MS = 1000
const SAVE_LABELS = { saving: '저장 중…', saved: '저장됨', error: '저장하지 못했어요', invalid: '제목을 입력해 주세요' }
const GUIDES_KEY = 'ddobak.showGuides'
const MAX_PAGE_WIDTH = 900
const ZOOM_STEP = 0.25
// 펜을 이만큼 멈추면 그 줄을 인식해 보정안을 만든다. 줄 묶기(2.5초)보다 길게 잡아 생각하며 멈출 때마다 인식 횟수가 닳지 않게 한다.
const OCR_IDLE_MS = 4000

/** 획이 바뀐 페이지: 지워진 획의 보정 글자는 정리한다 */
const withStrokes = (page, strokes) => ({ ...page, strokes, corrections: pruneCorrections(page.corrections, strokes) })

const touches = (correction, ids) => correction.chars.some((ch) => ch.strokeIds.some((id) => ids.includes(id)))

function loadFlag(key) {
  try {
    return localStorage.getItem(key) === 'true'
  } catch {
    return false
  }
}

function saveFlag(key, value) {
  try {
    localStorage.setItem(key, String(value))
  } catch {
    // 저장소를 쓸 수 없는 환경이면 이번 화면에서만 적용
  }
}

export default function NoteEditor({ noteId, folder, onBack, onViewPost, settings = DEFAULT_SETTINGS, onSettingsChange }) {
  const [loadError, setLoadError] = useState('')
  const [title, setTitle] = useState('')
  const [meta, setMeta] = useState(null) // { version, page }
  const [history, setHistory] = useState(null) // present = 페이지 배열 [{ strokes }]
  const [tool, setTool] = useState('pen')
  const [penColor, setPenColor] = useState(PEN_COLORS[0])
  const [highlighterColor, setHighlighterColor] = useState(HIGHLIGHTER_COLORS[0])
  const [toolPrefs, setToolPrefs] = useState(loadToolPrefs) // { penWidth, highlighterWidth, eraserSize, eraserMode } — 이 기기에 기억
  const [showGuides, setShowGuides] = useState(() => loadFlag(GUIDES_KEY))
  const [showLines, setShowLines] = useState(false)
  const [saveState, setSaveState] = useState('saved')
  const [ocrLabels, setOcrLabels] = useState({}) // 줄 id → 인식 결과 표시
  const [selection, setSelection] = useState(null) // { pageIndex, ids }
  const [showSettings, setShowSettings] = useState(false)
  const [showPublish, setShowPublish] = useState(false)
  const [bar, setBar] = useState(null) // 보정 막대: { mode: 'suggest', pageIndex, correction } | { mode: 'edit', pageIndex, correctionId } | { mode: 'busy' | 'message' }
  const [zoom, setZoom] = useState(1)
  const [baseWidth, setBaseWidth] = useState(MAX_PAGE_WIDTH)
  // AI 요약: summary = { lines, at } (서버에 저장된 것), suggestion = 제목 추천
  const [summary, setSummary] = useState(null)
  const [summaryState, setSummaryState] = useState('idle') // idle | busy | error
  const [summaryError, setSummaryError] = useState('')
  const [summaryPages, setSummaryPages] = useState(0)
  const [suggestion, setSuggestion] = useState(null)
  const [showSummary, setShowSummary] = useState(false)
  const [staleOnLoad, setStaleOnLoad] = useState(false)
  const summaryBaseRef = useRef(undefined) // 요약할 때(또는 열 때)의 페이지 — 이후 바뀌면 "요약 뒤에 바뀜"

  const dirtyRef = useRef(false)
  const scrollRef = useRef(null)
  const latestPagesRef = useRef(null)
  const lineWatchRef = useRef(null) // 마지막으로 쓴 획 { pageIndex, strokeId, at }
  const idleTimerRef = useRef(0)
  const ocrRequestedRef = useRef(new Set())
  const zoomRef = useRef(1)
  const pinchStartRef = useRef(1)
  const pendingScrollRef = useRef(null)
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  const pages = history?.present ?? null
  const ready = history !== null
  latestPagesRef.current = pages
  zoomRef.current = zoom

  // 불러오기
  useEffect(() => {
    let cancelled = false
    getNote(noteId)
      .then((note) => {
        if (cancelled) return
        const content = parseContent(note.content)
        setTitle(note.title)
        const lines = summaryLines(note.summary)
        setSummary(lines.length > 0 ? { lines, at: note.summarizedAt } : null)
        setStaleOnLoad(isSummaryStale(note.updatedAt, note.summarizedAt))
        setMeta({ version: content.version, page: content.page })
        setHistory(createHistory(content.pages))
      })
      .catch((e) => {
        if (!cancelled) setLoadError(e.message)
      })
    return () => {
      cancelled = true
    }
  }, [noteId])

  // 자동 저장: 마지막 변경 1초 뒤, 첫 페이지 썸네일도 함께
  useEffect(() => {
    if (!history || !meta || !dirtyRef.current) return undefined
    if (!title.trim()) {
      setSaveState('invalid')
      return undefined
    }
    setSaveState('saving')
    const timer = setTimeout(() => {
      const content = serializeContent({ version: meta.version, page: meta.page, pages: history.present })
      let thumbnail
      try {
        thumbnail = renderThumbnail(history.present[0], settings.fontId)
      } catch {
        thumbnail = undefined // 썸네일을 못 만들어도 저장은 한다
      }
      updateNote(noteId, { title: title.trim(), content, thumbnail })
        .then(() => setSaveState('saved'))
        .catch(() => setSaveState('error'))
    }, SAVE_DELAY_MS)
    return () => clearTimeout(timer)
  }, [history, title, meta, noteId, settings.fontId])

  useEffect(() => () => clearTimeout(idleTimerRef.current), [])

  // 화면 너비에 맞춘 기본 페이지 너비 (확대 1배 기준)
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const measure = () => setBaseWidth(Math.min(MAX_PAGE_WIDTH, el.clientWidth - 32))
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [ready])

  // 확대 뒤 손가락 가운데가 같은 곳을 가리키도록 스크롤 보정
  useLayoutEffect(() => {
    const el = scrollRef.current
    const pending = pendingScrollRef.current
    if (!el || !pending) return
    el.scrollLeft = pending.scrollLeft
    el.scrollTop = pending.scrollTop
    pendingScrollRef.current = null
  }, [zoom])

  const applyZoom = useCallback((nextZoom, clientX, clientY) => {
    const el = scrollRef.current
    const current = zoomRef.current
    const next = clampZoom(nextZoom)
    if (!el || next === current) return
    const rect = el.getBoundingClientRect()
    const cx = clientX === undefined ? rect.width / 2 : clientX - rect.left
    const cy = clientY === undefined ? rect.height / 2 : clientY - rect.top
    pendingScrollRef.current = zoomAround({ zoom: current, nextZoom: next, scrollLeft: el.scrollLeft, scrollTop: el.scrollTop, cx, cy })
    setZoom(next)
  }, [])

  const handlePinch = useCallback(({ phase, ratio, clientX, clientY }) => {
    if (phase === 'start') pinchStartRef.current = zoomRef.current
    else if (phase === 'move') applyZoom(pinchStartRef.current * ratio, clientX, clientY)
    else if (phase === 'cancel') setZoom(pinchStartRef.current) // 손바닥이 만든 확대는 되돌린다
  }, [applyZoom])

  // 손가락은 편집 화면 전체에서 직접 처리한다 (종이 밖 여백에서도 손바닥으로 화면이 밀리지 않게).
  // 펜이 닿는 순간 화면에 남아 있는 손은 손바닥으로 보고, 그 손이 밀어 놓은 화면을 되돌린다
  const pinchHandlerRef = useRef(handlePinch)
  pinchHandlerRef.current = handlePinch
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const pan = createTouchPan({
      getScroll: () => ({ left: el.scrollLeft, top: el.scrollTop }),
      setScroll: ({ left, top }) => {
        el.scrollLeft = left
        el.scrollTop = top
      },
      onPinch: (p) => pinchHandlerRef.current(p),
    })
    const mine = new Set() // 이 화면에서 시작한 손가락
    const onDown = (e) => {
      if (e.pointerType === 'pen') pan.penDown()
      else if (e.pointerType === 'touch' && pan.down(e.pointerId, e.clientX, e.clientY)) mine.add(e.pointerId)
    }
    const onMove = (e) => {
      if (e.pointerType === 'pen') pan.penActive() // 쓰는 중이거나 펜슬을 가까이 댐
      else if (e.pointerType === 'touch' && mine.has(e.pointerId)) pan.move(e.pointerId, e.clientX, e.clientY)
    }
    const onUp = (e) => {
      if (e.pointerType === 'pen') pan.penActive()
      else if (e.pointerType === 'touch' && mine.delete(e.pointerId)) pan.up(e.pointerId)
    }
    // iPad Safari는 펜슬·손가락을 길게 누르거나 빠르게 다시 찍으면 텍스트 선택·확대 같은 자기 동작을 먼저 살핀다.
    // 그동안 펜 입력이 잠깐 끊기므로(획 앞부분이 안 써짐) 필기 영역에서는 기본 동작을 막는다. 버튼·입력칸은 그대로
    const blockNative = (e) => {
      if (e.target instanceof Element && e.target.closest('button, a, input, textarea, select, label, [role="menu"]')) return
      if (e.cancelable) e.preventDefault()
    }
    el.addEventListener('touchstart', blockNative, { passive: false })
    el.addEventListener('touchmove', blockNative, { passive: false })
    el.addEventListener('pointerdown', onDown)
    window.addEventListener('pointermove', onMove, { passive: true })
    window.addEventListener('pointerup', onUp, { passive: true })
    window.addEventListener('pointercancel', onUp, { passive: true })
    return () => {
      el.removeEventListener('touchstart', blockNative)
      el.removeEventListener('touchmove', blockNative)
      el.removeEventListener('pointerdown', onDown)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [ready])

  // PC: Ctrl + 휠(트랙패드 핀치)로 확대·축소
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return undefined
    const onWheel = (e) => {
      if (!e.ctrlKey) return
      e.preventDefault()
      applyZoom(zoomRef.current * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [applyZoom, ready])

  // 노트를 처음 연 순간의 페이지를 기준으로 삼는다
  useEffect(() => {
    if (history && summaryBaseRef.current === undefined) summaryBaseRef.current = history.present
  }, [history])

  const summaryStale = Boolean(summary) && (staleOnLoad || (pages !== null && pages !== summaryBaseRef.current))

  const runSummary = useCallback(async () => {
    const current = latestPagesRef.current
    if (!current) return
    const indexes = pagesToSummarize(current)
    setShowSummary(true)
    if (indexes.length === 0) {
      setSummaryState('error')
      setSummaryError('요약할 필기가 없어요. 먼저 필기를 해 주세요.')
      return
    }
    setSummaryState('busy')
    setSummaryPages(indexes.length)
    setSummaryError('')
    try {
      await ensureFont(settingsRef.current.fontId) // 보정된 글자를 보정 글씨체로 그리려고
      const images = indexes.map((i) => renderSummaryPage(current[i], settingsRef.current.fontId))
      const res = await summarizeNote(noteId, images)
      summaryBaseRef.current = current
      setStaleOnLoad(false)
      setSummary({ lines: res.summary, at: res.summarizedAt })
      setSuggestion(res.title ?? null)
      setSummaryState('idle')
    } catch (e) {
      setSummaryState('error')
      setSummaryError(e.message || '지금은 요약을 만들 수 없어요.')
    }
  }, [noteId])

  const openSummary = () => {
    if (showSummary) {
      setShowSummary(false)
      return
    }
    setShowSummary(true)
    if (!summary && summaryState !== 'busy') runSummary()
  }

  const useSuggestedTitle = () => {
    if (!suggestion) return
    dirtyRef.current = true
    setTitle(suggestion)
    setSuggestion(null)
  }

  const linesByPage = useMemo(() => (pages ?? []).map((p) => groupLines(p.strokes)), [pages])

  const changePages = useCallback((next) => {
    dirtyRef.current = true
    setHistory((h) => push(h, next))
  }, [])

  const updatePage = (pageIndex, fn) => changePages(pages.map((p, i) => (i === pageIndex ? withStrokes(p, fn(p.strokes)) : p)))
  const updateCorrections = (pageIndex, fn) => changePages(pages.map((p, i) => (i === pageIndex ? { ...p, corrections: fn(p.corrections ?? []) } : p)))

  // 획들을 글자 인식(Google Vision)으로 보내고 목표 글씨체 보정안을 만든다.
  // manual: 올가미 "보정"처럼 사용자가 직접 부른 것 → 진행·실패를 막대에 보여 준다
  const requestCorrection = useCallback(({ pageIndex, ids, lineId = null, manual = false }) => {
    const page = latestPagesRef.current?.[pageIndex]
    if (!page) return
    const corrected = correctedStrokeIds(page.corrections)
    const targets = page.strokes.filter((s) => ids.includes(s.id) && !isHighlighter(s) && !corrected.has(s.id))
    if (targets.length === 0) {
      if (manual) setBar({ mode: 'message', text: '보정할 글씨가 없어요.' })
      return
    }
    const image = renderLineToPng(targets)
    if (manual) setBar({ mode: 'busy' })
    const show = (next) => setBar((cur) => (manual || !cur || cur.mode === 'suggest' ? next : cur)) // 자동 보정안은 고르는 중인 막대를 덮지 않는다
    recognizeLine(image)
      .then((r) => {
        if (lineId) setOcrLabels((labels) => ({ ...labels, [lineId]: ocrLabel(r) }))
        const correction = buildCorrection({ ocr: r, origin: image.origin, strokes: targets, fontId: settingsRef.current.fontId })
        if (correction) show({ mode: 'suggest', pageIndex, correction })
        else if (manual) show({ mode: 'message', text: r.engine === 'fake' ? '가짜 인식이라 보정할 수 없어요. (API 키 없음)' : '글자를 찾지 못했어요.' })
      })
      .catch((e) => {
        if (lineId) setOcrLabels((labels) => ({ ...labels, [lineId]: ocrErrorLabel(e) }))
        if (manual) show({ mode: 'message', text: ocrErrorLabel(e) })
      })
  }, [])

  // 한 줄이 끝나면 자동으로 보정안 (설정에서 끌 수 있음). 같은 줄·같은 획 수는 한 번만 부른다
  const autoCorrectLine = useCallback((pageIndex, line) => {
    if (!settingsRef.current.autoSuggest || line.kind !== 'text') return
    const key = `${line.id}:${line.strokeIds.length}`
    if (ocrRequestedRef.current.has(key)) return
    ocrRequestedRef.current.add(key)
    requestCorrection({ pageIndex, ids: line.strokeIds, lineId: line.id })
  }, [requestCorrection])

  function handlePenDown() {
    clearTimeout(idleTimerRef.current)
  }

  function handleStrokesChange(pageIndex, next, info) {
    const before = pages[pageIndex].strokes
    // 부분 지우개는 보정 글자(지운 자리)도 함께 바꿔서 넘긴다.
    // 올가미로 크기를 바꾼 보정 줄은 sized로 표시해 페이지 크기 맞추기에서 뺀다 (바꾼 크기 유지)
    const markSized = (cs) => (info?.resized ? (cs ?? []).map((c) => (touches(c, info.moved) ? { ...c, sized: true } : c)) : cs)
    changePages(pages.map((p, i) => {
      if (i !== pageIndex) return p
      return withStrokes({ ...p, corrections: markSized(info?.corrections ?? p.corrections) }, next)
    }))
    if (!info?.added || isHighlighter(info.added)) return

    // 새 획이 직전 줄에 이어지지 않으면(아래 왼쪽에서 시작 등) 직전 줄이 끝난 것
    const watch = lineWatchRef.current
    if (watch && watch.pageIndex === pageIndex) {
      const prevLine = groupLines(before).find((l) => l.strokeIds.includes(watch.strokeId))
      if (prevLine && isLineEnd({ line: prevLine, nextStroke: info.added, idleMs: Date.now() - watch.at })) {
        autoCorrectLine(pageIndex, prevLine)
      }
    }
    lineWatchRef.current = { pageIndex, strokeId: info.added.id, at: Date.now() }

    // 펜을 OCR_IDLE_MS 동안 떼고 있어도 줄이 끝난 것
    clearTimeout(idleTimerRef.current)
    idleTimerRef.current = setTimeout(() => {
      const w = lineWatchRef.current
      const latest = latestPagesRef.current?.[w?.pageIndex]?.strokes
      if (!w || !latest) return
      const line = groupLines(latest).find((l) => l.strokeIds.includes(w.strokeId))
      if (line) autoCorrectLine(w.pageIndex, line)
    }, OCR_IDLE_MS)
  }

  function changeHistory(fn) {
    dirtyRef.current = true
    setSelection(null)
    setHistory(fn)
  }

  function applySuggestion() {
    const { pageIndex, correction } = bar
    const page = pages[pageIndex]
    const live = page ? pruneCorrections([correction], page.strokes) : []
    if (live.length === 0) {
      setBar(null) // 그사이 획이 지워졌다
      return
    }
    const ids = live[0].chars.flatMap((c) => c.strokeIds)
    updateCorrections(pageIndex, (cs) => [...removeCorrections(cs, ids), live[0]])
    setBar({ mode: 'edit', pageIndex, correctionId: live[0].id })
  }

  function chooseTool(next) {
    setTool(next)
    if (next !== 'lasso') setSelection(null)
  }

  function toggleGuides() {
    setShowGuides((v) => {
      saveFlag(GUIDES_KEY, !v)
      return !v
    })
  }

  if (loadError) {
    return (
      <div className="editor-message">
        <p className="error">{loadError}</p>
        <button type="button" onClick={onBack}>목록으로</button>
      </div>
    )
  }
  if (!history) return <div className="editor-message">노트를 여는 중…</div>

  const tidied = pages.some((p) => p.strokes.some((s) => s.transform))
  const isHl = tool === 'highlighter'
  const strokeWidth = isHl ? toolPrefs.highlighterWidth : toolPrefs.penWidth
  const changePref = (key, value) => setToolPrefs((p) => {
    const next = { ...p, [key]: value }
    saveToolPrefs(next)
    return next
  })
  const pageWidth = Math.max(240, Math.round(baseWidth * zoom))
  const scale = pageWidth / 1000
  const barCorrection = bar?.mode === 'suggest' ? bar.correction
    : bar?.mode === 'edit' ? pages[bar.pageIndex]?.corrections?.find((c) => c.id === bar.correctionId) ?? null
    : null
  const barIds = barCorrection ? barCorrection.chars.flatMap((c) => c.strokeIds) : null

  return (
    <div className="editor">
      <header className="editor-bar">
        <button type="button" className="btn-quiet back" onClick={onBack} style={{ '--tab': folder ? FOLDER_COLORS[folder.color] : 'var(--line-strong)' }}>
          <BackIcon />
          <span className="back-tab" />
          <span className="back-label">{folder?.name ?? '전체 노트'}</span>
        </button>
        <input
          className="editor-title"
          value={title}
          maxLength={100}
          aria-label="노트 제목"
          onChange={(e) => {
            dirtyRef.current = true
            setTitle(e.target.value)
          }}
        />
        <span className={`save-state ${saveState}`} role="status">{SAVE_LABELS[saveState]}</span>
        <button
          type="button"
          className={`btn-quiet summary-btn${showSummary ? ' on' : ''}`}
          aria-label="AI 요약"
          aria-pressed={showSummary}
          onClick={openSummary}
        >
          <SummaryIcon />
          <span>AI 요약</span>
        </button>
        {onViewPost && (
          <button type="button" className="btn-quiet summary-btn publish-btn" aria-label="공개" onClick={() => setShowPublish(true)}>
            <ShareIcon />
            <span>공개</span>
          </button>
        )}
        <button type="button" className="btn-quiet icon-btn" aria-label="실행 취소" disabled={!canUndo(history)} onClick={() => changeHistory(undo)}>
          <UndoIcon />
        </button>
        <button type="button" className="btn-quiet icon-btn" aria-label="다시 실행" disabled={!canRedo(history)} onClick={() => changeHistory(redo)}>
          <RedoIcon />
        </button>
      </header>

      <ToolPalette
        tool={tool}
        onTool={chooseTool}
        penColor={penColor}
        onPenColor={setPenColor}
        highlighterColor={highlighterColor}
        onHighlighterColor={setHighlighterColor}
        prefs={toolPrefs}
        onPref={changePref}
        showGuides={showGuides}
        onToggleGuides={toggleGuides}
        showLines={showLines}
        onToggleLines={() => setShowLines((v) => !v)}
        tidied={tidied}
        onOpenSettings={() => setShowSettings(true)}
        onTidy={() => {
          setSelection(null)
          changePages(pages.map((p) => ({ ...p, strokes: tidied ? untidyPage(p.strokes) : tidyPage(p.strokes) })))
        }}
      />

      <main className="editor-pages" ref={scrollRef}>
        <div className="pages-inner">
          {pages.map((p, i) => {
            const selectedIds = selection?.pageIndex === i ? selection.ids : null
            const box = selectedIds?.length ? selectionBBox(p.strokes, selectedIds) : null
            const focusBox = barIds && bar.pageIndex === i ? selectionBBox(p.strokes, barIds) : null
            const corrected = selectedIds ? correctedStrokeIds(p.corrections) : null
            const touchedCorrection = selectedIds ? (p.corrections ?? []).find((c) => touches(c, selectedIds)) : null
            return (
              <div className="page" key={i} style={{ width: pageWidth }}>
                <NoteCanvas
                  strokes={p.strokes}
                  onStrokesChange={(next, info) => handleStrokesChange(i, next, info)}
                  tool={tool}
                  color={isHl ? highlighterColor : penColor}
                  width={strokeWidth}
                  eraserSize={toolPrefs.eraserSize}
                  eraserMode={toolPrefs.eraserMode}
                  showGuides={showGuides}
                  lines={linesByPage[i]}
                  showLines={showLines}
                  lineLabels={ocrLabels}
                  corrections={p.corrections}
                  focusBox={focusBox}
                  fontId={settings.fontId}
                  selectionIds={selectedIds}
                  onSelectionChange={(ids) => setSelection(ids.length ? { pageIndex: i, ids } : null)}
                  onPenDown={handlePenDown}
                />
                {box && (
                  <SelectionBar
                    count={selectedIds.length}
                    style={{ left: Math.max(0, (box.minX - 8) * scale), top: box.minY * scale > 64 ? (box.minY - 8) * scale - 52 : (box.maxY + 8) * scale + 8 }}
                    hasManualKind={p.strokes.some((s) => selectedIds.includes(s.id) && s.kind)}
                    canCorrect={p.strokes.some((s) => selectedIds.includes(s.id) && !isHighlighter(s) && !corrected.has(s.id))}
                    hasCorrected={Boolean(touchedCorrection)}
                    onCorrect={() => {
                      requestCorrection({ pageIndex: i, ids: selectedIds, manual: true })
                      setSelection(null)
                    }}
                    onPickChars={() => {
                      setBar({ mode: 'edit', pageIndex: i, correctionId: touchedCorrection.id })
                      setSelection(null)
                    }}
                    onRestore={() => {
                      updateCorrections(i, (cs) => removeCorrections(cs, selectedIds))
                      setSelection(null)
                    }}
                    onMarkDrawing={() => updatePage(i, (s) => setStrokesKind(s, selectedIds, 'drawing'))}
                    onMarkText={() => updatePage(i, (s) => setStrokesKind(s, selectedIds, 'text'))}
                    onAuto={() => updatePage(i, (s) => setStrokesKind(s, selectedIds, null))}
                    onDelete={() => {
                      updatePage(i, (s) => deleteStrokes(s, selectedIds))
                      setSelection(null)
                    }}
                    onClear={() => setSelection(null)}
                  />
                )}
              </div>
            )
          })}
          <button type="button" className="add-page" onClick={() => changePages([...pages, { strokes: [], corrections: [] }])}>
            페이지 추가
          </button>
        </div>
      </main>

      {showSummary && (
        <SummaryPanel
          state={summaryState}
          error={summaryError}
          pageCount={summaryPages}
          summary={summary}
          suggestion={suggestion && suggestion !== title.trim() ? suggestion : null}
          stale={summaryStale}
          onSummarize={runSummary}
          onUseTitle={useSuggestedTitle}
          onClose={() => setShowSummary(false)}
        />
      )}
      {showPublish && (
        <PublishDialog
          noteId={noteId}
          noteTitle={title.trim()}
          hasWriting={pages.some((p) => p.strokes.length > 0)}
          hasSummary={Boolean(summary)}
          saving={saveState !== 'saved'}
          onViewPost={onViewPost}
          onClose={() => setShowPublish(false)}
        />
      )}
      {showSettings && onSettingsChange && (
        <SettingsDialog settings={settings} onChange={onSettingsChange} onClose={() => setShowSettings(false)} />
      )}

      {bar && (
        <CorrectionBar
          bar={bar}
          correction={barCorrection}
          fontId={settings.fontId}
          onApply={applySuggestion}
          onToggle={(index) => updateCorrections(bar.pageIndex, (cs) => toggleChar(cs, bar.correctionId, index))}
          onRemove={() => {
            updateCorrections(bar.pageIndex, (cs) => removeCorrections(cs, barIds))
            setBar(null)
          }}
          onClose={() => setBar(null)}
        />
      )}

      <div className="zoom-control" role="group" aria-label="확대·축소">
        <button type="button" className="btn-quiet icon-btn" aria-label="축소" onClick={() => applyZoom(zoom - ZOOM_STEP)}>
          <ZoomOutIcon />
        </button>
        <button type="button" className="btn-quiet zoom-value" aria-label="원래 크기로" onClick={() => applyZoom(1)}>
          {Math.round(zoom * 100)}%
        </button>
        <button type="button" className="btn-quiet icon-btn" aria-label="확대" onClick={() => applyZoom(zoom + ZOOM_STEP)}>
          <ZoomInIcon />
        </button>
      </div>
    </div>
  )
}
