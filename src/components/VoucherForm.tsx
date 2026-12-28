import Switch from './ui/Switch'
import DateField from './ui/DateField'
import { GlassCard, GlassTabs } from './liquid-glass'
import OperatorMenu from './ui/OperatorMenu'
import { useState, useMemo, useRef, useEffect } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { EASE_DRAWER, EASE_OUT, SPRING } from '../lib/motion'
import { useNavigate } from 'react-router-dom'
import type { Voucher } from '../types'
import { useVouchers } from '../contexts/VoucherContext'
import { useSubscription } from '../contexts/SubscriptionContext'
import { defaultExpiryDate } from '../utils/helpers'
import { extractFromSMS, type ExtractedVoucher } from '../utils/smsExtractor'
import { analyzeVoucherImage } from '../lib/gemini'
import { scanVoucherImageLocally } from '../lib/ocr'
import Icon from './ui/Icon'
import VaultUnlockSheet from './VaultUnlockSheet'
import VaultSetupSheet from './VaultSetupSheet'
import ConfirmDialog from './ConfirmDialog'
import { useModalHistory } from '../hooks/useModalHistory'
import { useFocusTrap } from '../hooks/useFocusTrap'
import { useT } from '../lib/i18n'

// Only ₪ and item-vouchers are selectable: the old $/€ options were never persisted
// (no currency column), so a "$40" voucher silently displayed and summed as ₪40.
type AmountUnit = '₪' | '$' | '€' | 'אחר' | 'פריט'
import toast from '../lib/toast'
import type { Html5Qrcode } from 'html5-qrcode'
import { supabase } from '../lib/supabase'
import { useE2EE } from '../contexts/E2EEContext'
import { isEncryptedField } from '../lib/e2ee'
import { haptic } from '../lib/haptics'
import Button from './ui/Button'
import TextField from './ui/TextField'

// Wizard step ids (add mode only; edit mode renders everything at once)
const STEP_STORE = 1
const STEP_CODE = 2
const STEP_BALANCE = 3
const STEP_EXPIRY = 4
const STEP_DETAILS = 5
const STEP_SUCCESS = 6
const INPUT_STEPS = [STEP_STORE, STEP_CODE, STEP_BALANCE, STEP_EXPIRY, STEP_DETAILS]

// ── Date display helpers (Israeli format DD.MM.YYYY) ──────────────────────────
function isoToDisplay(iso: string): string {
  if (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-')
    return `${d}.${m}.${y}`
  }
  return iso
}

// Builds an ISO date only if the day/month/year form a REAL calendar date.
// "31.02.2026" or "31.04.2026" used to pass the naive 1-31 check and produce an
// invalid ISO string that silently became "no expiry".
function buildISO(dStr: string, mStr: string, y: string): string | null {
  const d = +dStr, m = +mStr
  if (m < 1 || m > 12 || d < 1 || d > 31) return null
  const dt = new Date(Number(y), m - 1, d)
  if (dt.getFullYear() !== Number(y) || dt.getMonth() !== m - 1 || dt.getDate() !== d) return null
  return `${y}-${mStr}-${dStr}`
}

function parseDisplayToISO(val: string): string | null {
  const digitsOnly = val.replace(/\D/g, '')
  if (/^\d{6}$/.test(digitsOnly)) {
    return buildISO(digitsOnly.slice(0, 2), digitsOnly.slice(2, 4), '20' + digitsOnly.slice(4, 6))
  }
  if (/^\d{8}$/.test(digitsOnly)) {
    return buildISO(digitsOnly.slice(0, 2), digitsOnly.slice(2, 4), digitsOnly.slice(4, 8))
  }
  const match = val.match(/^(\d{1,2})[.\-/](\d{1,2})[.\-/](\d{2,4})$/)
  if (match) {
    let y = match[3]; if (y.length === 2) y = '20' + y
    return buildISO(match[1].padStart(2, '0'), match[2].padStart(2, '0'), y)
  }
  return null
}

// True when the field holds a complete-looking date (6 or 8 digits, or d.m.y)
// that does NOT resolve to a real calendar date — used to warn at save time.
function isCompleteButInvalidDate(val: string): boolean {
  const digitsOnly = val.replace(/\D/g, '')
  const looksComplete = /^\d{6}$/.test(digitsOnly) || /^\d{8}$/.test(digitsOnly) ||
    /^\d{1,2}[.\-/]\d{1,2}[.\-/]\d{2,4}$/.test(val)
  return looksComplete && parseDisplayToISO(val) === null
}

interface Props {
  voucher?: Voucher
  onClose: () => void
  onSave: (v: any) => void
}

const newDraftId = () => crypto.randomUUID?.()

export default function VoucherForm({ voucher, onClose, onSave }: Props) {
  const { categories, stores, superVouchers, catalogStatus, reloadCatalog, addStore, addCategory, vouchers, archivedVouchers } = useVouchers()
  const { isPro } = useSubscription()
  const { hasVault, isVaultUnlocked, encrypt, decrypt, decryptedMap } = useE2EE()
  const { t } = useT()
  const navigate = useNavigate()

  const isEdit = !!voucher
  // Edit renders all sections at once (single scroll); add is a stepped wizard.
  const [step, setStep] = useState(STEP_STORE)
  const showAll = isEdit
  const [savedSummary, setSavedSummary] = useState<{ id?: string; store: string; balance: number } | null>(null)
  const reduceMotion = useReducedMotion()
  // +1 = forward, -1 = back — decides which side the next step slides in from (RTL-aware)
  const stepDirRef = useRef(1)
  // Skips the step-slide on the wizard's very first paint (the panel entrance covers it)
  const mountedRef = useRef(false)
  useEffect(() => { mountedRef.current = true }, [])

  const [storeName, setStoreName] = useState(voucher?.store_name || '')
  const [storeSearch, setStoreSearch] = useState(voucher?.store_name || '')
  const [showStoreDropdown, setShowStoreDropdown] = useState(false)
  // One id for all attempts to save this voucher, so a retry can never create it twice
  const draftIdRef = useRef(newDraftId())
  const storeFieldRef = useRef<HTMLDivElement>(null)
  const [amount, setAmount] = useState(voucher?.amount?.toString() || '')
  const [balance] = useState(voucher?.balance?.toString() || '')
  const [itemName, setItemName] = useState(() => {
    if (voucher?.item_name) return voucher.item_name
    if (voucher?.notes?.startsWith('📦 ')) return voucher.notes.split('\n')[0].slice('📦 '.length)
    return ''
  })
  const [usageAmount, setUsageAmount] = useState('')
  const [storeUsedInput, setStoreUsedInput] = useState('')
  // Paste-from-SMS / photo quick fill (add mode only)
  const [showSmsPaste, setShowSmsPaste] = useState(false)
  const [smsText, setSmsText] = useState('')
  const [analyzingImage, setAnalyzingImage] = useState(false)
  const imageInputRef = useRef<HTMLInputElement>(null)
  const [actualCost, setActualCost] = useState(voucher?.actual_cost?.toString() || '')
  const [code, setCode] = useState(voucher?.code || '')
  const [cvv, setCvv] = useState(voucher?.cvv || '')
  const [expiryDate, setExpiryDate] = useState(voucher?.expiry_date || defaultExpiryDate())
  const [displayDate, setDisplayDate] = useState(() => isoToDisplay(voucher?.expiry_date || defaultExpiryDate()))
  const [selectedCats, setSelectedCats] = useState<string[]>(voucher?.categories || [])
  const [tags, setTags] = useState(voucher?.tags?.join(', ') || '')
  const [notes, setNotes] = useState(() => {
    const n = voucher?.notes || ''
    if (!voucher?.item_name && n.startsWith('📦 ')) return n.split('\n').slice(1).join('\n')
    return n
  })
  const [link, setLink] = useState(voucher?.link || '')
  const [source, setSource] = useState(voucher?.source || '')
  const [newCatName, setNewCatName] = useState('')
  const [showCatInput, setShowCatInput] = useState(false)
  const [showCatDropdown, setShowCatDropdown] = useState(false)
  const [loading, setLoading] = useState(false)
  const [showTagSuggestions, setShowTagSuggestions] = useState(false)
  const [isLocked, setIsLocked] = useState(voucher?.is_locked || false)
  const [lockReason, setLockReason] = useState(voucher?.lock_reason || '')
  const [showScanner, setShowScanner] = useState(false)
  const [amountUnit, setAmountUnit] = useState<AmountUnit>(() => {
    if (voucher?.item_name || voucher?.notes?.startsWith('📦 ')) return 'פריט'
    return '₪'
  })

  // E2EE vault — creation/unlock both go through the shared sheets, replacing the
  // in-form overlay that had its own (weaker) password rules and unlock paths.
  // Encryption is on by default for EVERYONE, guests included — a guest's vault
  // is opened by fingerprint / recovery phrase (the same no-password path OAuth
  // users take), and a later account merge re-seals the data (see e2eeMerge.ts).
  const [e2eeEnabled, setE2eeEnabled] = useState(
    voucher?.is_e2ee ?? (localStorage.getItem('gs_e2ee_default') !== 'false')
  )
  const [showVaultUnlock, setShowVaultUnlock] = useState(false)
  const [showVaultSetup, setShowVaultSetup] = useState(false)
  const [pendingSubmitAfterUnlock, setPendingSubmitAfterUnlock] = useState(false)
  // Escape hatch from the vault gate: the user declined/failed to open the vault
  // and explicitly chose to save this voucher without encryption (one-shot).
  const [showPlainFallback, setShowPlainFallback] = useState(false)
  const plainOverrideRef = useRef(false)
  // Live mirrors for the vault-gate close handler (state there may lag a tick)
  const unlockedRef = useRef(isVaultUnlocked)
  const pendingRef = useRef(false)
  useEffect(() => { unlockedRef.current = isVaultUnlocked }, [isVaultUnlocked])
  useEffect(() => { pendingRef.current = pendingSubmitAfterUnlock }, [pendingSubmitAfterUnlock])

  // The vault gate closed. Success is handled by the resubmit-after-unlock
  // effect; a dismissal WITHOUT an open vault used to strand the user in a
  // save → gate → save loop — now it offers saving without encryption.
  function handleVaultGateClosed() {
    setShowVaultUnlock(false)
    setShowVaultSetup(false)
    window.setTimeout(() => {
      if (unlockedRef.current || !pendingRef.current) return
      setPendingSubmitAfterUnlock(false)
      setShowPlainFallback(true)
    }, 250)
  }

  // Explicit "save without encryption" action offered directly inside the vault
  // sheets — previously the only way there was dismissing the sheet (✕/backdrop,
  // which reads as "cancel", not "skip encryption") and waiting ~250ms for a
  // SEPARATE confirm dialog to appear. This button's own label already states
  // the choice unambiguously, so it acts immediately with no extra prompt.
  function handleSkipEncryption() {
    setShowVaultUnlock(false)
    setShowVaultSetup(false)
    setShowPlainFallback(false)
    setPendingSubmitAfterUnlock(false)
    plainOverrideRef.current = true
    handleSubmit()
  }
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false)
  const scannerRef = useRef<Html5Qrcode | null>(null)
  /** Existing voucher sharing this code, or undefined. Locked-vault E2EE vouchers
      can't be compared (their plaintext isn't in decryptedMap) and are skipped. */
  function findDuplicate() {
    const normalizedCode = code.toLowerCase().trim()
    if (!normalizedCode) return undefined
    const allVouchers = [...vouchers, ...archivedVouchers]
    const notSelf = (v: Voucher) => !voucher || v.id !== voucher.id
    return (
      allVouchers.find(v => !v.is_e2ee && v.code.toLowerCase().trim() === normalizedCode && notSelf(v)) ??
      allVouchers.find(v => v.is_e2ee && (decryptedMap.get(v.id)?.code ?? '').toLowerCase().trim() === normalizedCode && notSelf(v))
    )
  }

  // Surfaced inline on the code step so a duplicate is caught right after it's typed,
  // instead of only via a confirm() at the very end of the wizard.
  const duplicateVoucher = findDuplicate()

  // Operator quick-fill
  const [operators, setOperators] = useState<{ id: string; name: string; url: string }[]>([])
  const [operatorsLoaded, setOperatorsLoaded] = useState(false)


  useEffect(() => () => { stopScanner() }, [])  

  async function loadOperators() {
    if (operatorsLoaded) return
    const { data } = await supabase.rpc('get_balance_operators')
    if (data) setOperators(data)
    setOperatorsLoaded(true)
  }

  const scannerDivId = 'qr-scanner-div'

  const existingTags = useMemo(() => {
    const tagSet = new Set<string>()
    ;[...vouchers, ...archivedVouchers].forEach(v => v.tags?.forEach(tg => tagSet.add(tg)))
    return [...tagSet].sort()
  }, [vouchers, archivedVouchers])

  const currentTagInput = tags.split(',').pop()?.trim() || ''
  const addedTagsList = tags.split(',').map(tg => tg.trim()).filter(Boolean)
  const tagSuggestions = currentTagInput.length >= 1
    ? existingTags.filter(tg => tg.toLowerCase().includes(currentTagInput.toLowerCase()) && !addedTagsList.includes(tg)).slice(0, 5)
    : []

  function addTagSuggestion(tag: string) {
    const parts = tags.split(',')
    parts[parts.length - 1] = tag
    setTags(parts.map(tg => tg.trim()).filter(Boolean).join(', ') + ', ')
    setShowTagSuggestions(false)
  }

  const filteredStores = [
    ...stores.filter(s => s.name.toLowerCase().includes(storeSearch.toLowerCase())),
    ...superVouchers.filter(sv => sv.name.toLowerCase().includes(storeSearch.toLowerCase())).map(sv => ({ id: sv.id, name: sv.name })),
  ].filter((s, i, arr) => arr.findIndex(x => x.name === s.name) === i)

  // The dropdown opens directly below the input, inside the modal's own scrollable
  // body — on a short modal (or with the on-screen keyboard eating vertical space)
  // it can render past the visible fold with nothing to reveal it, so the list
  // "disappears" until the user manually scrolls down to find it. Scroll it into
  // view as soon as it opens instead of waiting on that.
  useEffect(() => {
    if (!showStoreDropdown || !storeSearch) return
    const timer = setTimeout(() => {
      storeFieldRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }, 60)
    return () => clearTimeout(timer)
  }, [showStoreDropdown, storeSearch])

  async function startScanner() {
    setShowScanner(true)
    setTimeout(async () => {
      try {
        // Loaded on demand — the scanner library is ~375 KB and most sessions never open it
        const { Html5Qrcode } = await import('html5-qrcode')
        const scanner = new Html5Qrcode(scannerDivId)
        scannerRef.current = scanner
        await scanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 250, height: 150 } },
          (decodedText) => { setCode(decodedText); stopScanner(); toast.success(t('form.scan.success')) },
          () => {}
        )
      } catch {
        toast.error(t('form.scan.camera.error'))
        setShowScanner(false)
      }
    }, 100)
  }

  async function stopScanner() {
    try {
      if (scannerRef.current?.isScanning) { await scannerRef.current.stop(); scannerRef.current.clear() }
    } catch {}
    scannerRef.current = null
    setShowScanner(false)
  }

  function toggleCat(cat: string) {
    setSelectedCats(prev => prev.includes(cat) ? prev.filter(c => c !== cat) : [...prev, cat])
  }

  useEffect(() => {
    if (!voucher?.is_e2ee || !isVaultUnlocked) return
    async function decryptInitial() {
      if (isEncryptedField(code)) { try { setCode(await decrypt(code)) } catch {} }
      if (isEncryptedField(cvv))  { try { setCvv(await decrypt(cvv)) }   catch {} }
    }
    decryptInitial()
  }, [isVaultUnlocked]) // eslint-disable-line react-hooks/exhaustive-deps

  const hasEncryptedVouchers = [...vouchers, ...archivedVouchers].some(v => v.is_e2ee)

  function openVaultGate() {
    if (hasVault || hasEncryptedVouchers) setShowVaultUnlock(true)
    else setShowVaultSetup(true)
  }

  function handleToggleE2EE() {
    if (!e2eeEnabled) {
      if (!isVaultUnlocked) openVaultGate()
      else setE2eeEnabled(true)
    } else setE2eeEnabled(false)
  }

  // Once the vault opens (via either sheet), finish what the user started
  useEffect(() => {
    if (!isVaultUnlocked || !pendingSubmitAfterUnlock) return
    setPendingSubmitAfterUnlock(false)
    handleSubmit()
  }, [isVaultUnlocked]) // eslint-disable-line react-hooks/exhaustive-deps

  function handleAddStore() {
    const name = storeSearch.trim()
    if (!name) return
    // The voucher only needs the name — filing it in the store list can happen behind the scenes
    setStoreName(name)
    setShowStoreDropdown(false)
    void addStore(name).catch(() => {})
  }

  // Fill the form from an extracted voucher; returns how many fields were set.
  function applyExtracted(ex: ExtractedVoucher): number {
    let filled = 0
    if (ex.store_name) { setStoreName(ex.store_name); setStoreSearch(ex.store_name); filled++ }
    if (ex.code) { setCode(ex.code); filled++ }
    if (ex.cvv) { setCvv(ex.cvv); filled++ }
    if (ex.amount != null) { setAmount(String(ex.amount)); filled++ }
    if (ex.link) { setLink(ex.link); filled++ }
    if (Array.isArray(ex.categories) && ex.categories.length > 0) { setSelectedCats(ex.categories); filled++ }
    if (ex.expiry_date && /^\d{4}-\d{2}-\d{2}$/.test(ex.expiry_date)) {
      setExpiryDate(ex.expiry_date); setDisplayDate(isoToDisplay(ex.expiry_date)); filled++
    }
    return filled
  }

  // Parse a pasted voucher SMS/email — client-side regex, works offline. The
  // promised "paste SMS" input the onboarding advertised but was never wired up.
  function applySms() {
    const text = smsText.trim()
    if (!text) return
    const filled = applyExtracted(extractFromSMS(text, stores.map(s => s.name)))
    if (filled === 0) { toast.error(t('form.sms.none')); return }
    toast.success(t('form.sms.filled', { count: filled }))
    setShowSmsPaste(false); setSmsText('')
  }

  // Analyze a voucher photo. Pro gets the more accurate Gemini "smart scan"
  // (analyze-voucher Edge Function — a per-call cost, so reserved for Pro);
  // everyone else gets a fully client-side Tesseract.js OCR pass (ocr.ts) —
  // free and unlimited, since it runs entirely in the browser with no server
  // call. Weaker on a hard photo (glare, an angle, an unusual font) than the
  // Gemini path, but real, immediate, and costs nothing to offer to everyone.
  //
  // If the Gemini call itself fails for ANY reason — no API key configured
  // server-side, a network error, the edge function being down, a rate limit
  // — Pro used to just see an error with no scan result at all, even though
  // a free fallback exists and could still deliver something. Scanning is
  // never gated on having a working AI API connection: any Gemini failure
  // falls straight through to the same local OCR everyone else gets.
  async function handleImagePick(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = '' // allow re-picking the same file
    if (!file) return
    setAnalyzingImage(true)
    try {
      const knownStores = stores.map(s => s.name)
      let extracted: ExtractedVoucher
      let usedFallback = false
      if (isPro) {
        try {
          extracted = await analyzeVoucherImage(file)
        } catch (err) {
          console.warn('[scan] Gemini smart scan failed, falling back to local OCR', err)
          extracted = await scanVoucherImageLocally(file, knownStores)
          usedFallback = true
        }
      } else {
        extracted = await scanVoucherImageLocally(file, knownStores)
      }
      const filled = applyExtracted(extracted)
      if (filled === 0) toast.error(t('form.sms.none'))
      else {
        toast.success(t('form.sms.filled', { count: filled }))
        if (usedFallback) toast(t('form.scan.fallback.local'), { icon: 'ℹ️' })
        setShowSmsPaste(false)
      }
    } catch (err: any) {
      toast.error(err?.message?.includes('GEMINI_API_KEY') ? t('form.scan.unavailable') : t('form.scan.error'))
    } finally {
      setAnalyzingImage(false)
    }
  }

  async function handleAddCat() {
    if (!newCatName.trim()) return
    // addCategory toasts + throws on failure — keep the input open so the user can retry
    try { await addCategory(newCatName.trim()) } catch { return }
    setSelectedCats(prev => [...prev, newCatName.trim()])
    setNewCatName('')
    setShowCatInput(false)
  }

  // Per-step "Next" gate (add-mode wizard only)
  function validateStep(s: number): boolean {
    if (s === STEP_STORE && !storeName.trim()) { toast.error(t('form.error.store.required')); return false }
    if (s === STEP_CODE && !code.trim()) { toast.error(t('form.error.code.required')); return false }
    if (s === STEP_BALANCE && amountUnit === 'פריט' && !itemName.trim()) { toast.error(t('form.error.item.required')); return false }
    // An impossible date (31.02) silently became "no expiry" — block it so the
    // user fixes the typo instead of losing the expiry, reminder and sort.
    if (s === STEP_EXPIRY && displayDate.trim() && isCompleteButInvalidDate(displayDate)) {
      toast.error(t('form.error.date.invalid')); return false
    }
    return true
  }

  function goNext() {
    if (!validateStep(step)) return
    const idx = INPUT_STEPS.indexOf(step)
    stepDirRef.current = 1
    if (idx < INPUT_STEPS.length - 1) setStep(INPUT_STEPS[idx + 1])
  }
  function goBack() {
    const idx = INPUT_STEPS.indexOf(step)
    stepDirRef.current = -1
    if (idx > 0) setStep(INPUT_STEPS[idx - 1])
  }

  function resetForm() {
    draftIdRef.current = newDraftId()
    setSavedSummary(null)
    setStep(STEP_STORE)
    setStoreName(''); setStoreSearch(''); setAmount(''); setItemName(''); setUsageAmount('')
    setStoreUsedInput(''); setActualCost(''); setCode(''); setCvv('')
    setExpiryDate(defaultExpiryDate()); setDisplayDate(isoToDisplay(defaultExpiryDate()))
    setSelectedCats([]); setTags(''); setNotes(''); setLink(''); setSource('')
    setIsLocked(false); setLockReason(''); setAmountUnit('₪')
  }

  async function handleSubmit(e?: React.FormEvent) {
    if (e) e.preventDefault()
    // Synchronous re-entry guard: `disabled={loading}` on the button isn't applied
    // until React commits, so a fast double-tap could fire addVoucher twice and
    // create a duplicate voucher.
    if (loading) return
    if (!storeName) return toast.error(t('form.error.store.required'))
    if (!code) return toast.error(t('form.error.code.required'))
    // Guard the quick-save and edit paths too (they bypass the per-step gate)
    if (displayDate.trim() && isCompleteButInvalidDate(displayDate)) return toast.error(t('form.error.date.invalid'))
    // Duplicates are surfaced inline on the code step (duplicateVoucher warning) —
    // the extra native confirm() here was a blocking OS dialog repeating the same
    // information, so it's gone.

    // plainOverrideRef = the user explicitly chose "save without encryption"
    // after declining the vault gate — a one-shot escape from the gate loop.
    const effectiveE2EE = e2eeEnabled && !plainOverrideRef.current
    if (effectiveE2EE && !isVaultUnlocked) {
      setPendingSubmitAfterUnlock(true)
      openVaultGate()
      return
    }

    setLoading(true)
    try {
      const used = parseFloat(usageAmount) || 0
      const parsedAmount = parseFloat(amount) || 0
      const newBalance = voucher
        ? Math.max(0, (voucher.balance ?? 0) - used)
        : (parseFloat(balance) || parsedAmount || 0)

      if (amountUnit === 'פריט' && !itemName.trim()) { toast.error(t('form.error.item.required')); return }

      const notesValue = notes.trim()

      let finalCode = code.trim()
      let finalCvv  = cvv.trim() || undefined
      if (effectiveE2EE) {
        try {
          if (!isEncryptedField(finalCode)) finalCode = await encrypt(finalCode)
          if (finalCvv && !isEncryptedField(finalCvv)) finalCvv = await encrypt(finalCvv)
        } catch {
          // onSave was never reached, so nobody else reports this one
          toast.error(t('voucher.save.error'))
          return
        }
      } else if (isEncryptedField(finalCode) || (finalCvv && isEncryptedField(finalCvv))) {
        // Saving as plaintext, but the field is still ciphertext — this only
        // happens when editing an E2EE voucher whose vault is locked (the input
        // shows nothing but state still holds "e2ee:iv:ct"). Writing it with
        // is_e2ee:false would store ciphertext as plaintext and lose the code
        // forever. Force the vault open instead of destroying the voucher.
        setLoading(false)
        plainOverrideRef.current = false
        toast.error(t('form.e2ee.unlock.to.edit'))
        setPendingSubmitAfterUnlock(true)
        openVaultGate()
        return
      }

      const v = {
        store_name: storeName,
        item_name: amountUnit === 'פריט' ? (itemName.trim() || undefined) : null,
        amount: parsedAmount,
        balance: newBalance,
        actual_cost: actualCost ? parseFloat(actualCost) : null,
        value_percent: actualCost && parsedAmount > 0 ? (parseFloat(actualCost) / parsedAmount) * 100 : null,
        code: finalCode,
        cvv: finalCvv,
        expiry_date: expiryDate || undefined,
        categories: selectedCats,
        tags: tags.split(',').map(tg => tg.trim()).filter(Boolean),
        notes: notesValue || undefined,
        link: link.trim() || undefined,
        source: source.trim() || undefined,
        // Only set on CREATE. On edit these were unconditionally written false,
        // silently clearing is_shared (who can spend this voucher) and is_archived
        // on every unrelated edit.
        ...(isEdit ? {} : { id: draftIdRef.current, is_archived: false, is_shared: false }),
        is_locked: isLocked,
        lock_reason: isLocked ? lockReason.trim() || undefined : undefined,
        is_e2ee: effectiveE2EE,
        _storeUsed: (voucher && used > 0) ? (storeUsedInput.trim() || null) : undefined,
      }
      const saved = await onSave(v) as unknown as (Voucher | undefined)
      haptic('success')
      if (isEdit) onClose()
      else { setSavedSummary({ id: saved?.id, store: storeName, balance: newBalance }); setStep(STEP_SUCCESS) }
    } catch {
      // error already handled by caller (toast shown in handleSave)
    } finally {
      plainOverrideRef.current = false
      setLoading(false)
    }
  }

  // Closing mid-wizard with typed content asks first — a stray backdrop tap used to
  // destroy a five-step form with no confirmation.
  function requestClose() {
    const dirty = !isEdit && step !== STEP_SUCCESS && (storeName.trim() || code.trim() || amount)
    if (dirty) setShowDiscardConfirm(true)
    else onClose()
  }

  // Android/browser Back closes the form (with the same discard guard) instead
  // of leaving the page mid-wizard
  useModalHistory(true, requestClose)
  // …and so do Escape and Tab: this sheet is the app's most-used modal but was
  // the only one a keyboard user could tab straight out of, into the page behind it.
  const panelRef = useRef<HTMLDivElement>(null)
  useFocusTrap(panelRef, { onEscape: requestClose })

  // Section visibility helper for the shared render (edit: all; add: gated by step)
  const show = (s: number) => showAll || step === s

  const inputCls = 'w-full px-4 py-3 border border-border rounded-2xl text-base bg-surface text-text focus:outline-hidden focus:ring-2 focus:ring-primary/40'

  return (
    // Centered on all breakpoints, not just sm:+ — anchoring this to the bottom edge on
    // mobile (items-end, flush bottom sheet) meant every keyboard open/close cycle across
    // the wizard's 5 steps jolted the sheet, since its anchor point was exactly where the
    // keyboard appears from. Centered + a real margin on every side barely moves when the
    // visual viewport shrinks for the keyboard.
    <motion.div
      className="fixed inset-0 bg-black/50 z-60 flex items-center justify-center p-4"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      transition={{ duration: 0.2 }}
      onClick={requestClose}
    >
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={isEdit ? t('form.edit.voucher') : t('form.add.voucher')}
        className="relative bg-surface w-full sm:max-w-lg rounded-[28px] max-h-[92dvh] flex flex-col overflow-hidden"
        initial={reduceMotion ? { opacity: 0 } : { opacity: 0, transform: 'translateY(12px) scale(0.96)' }}
        // transitionEnd clears the transform once settled: a lingering transform
        // on this card turns it into the containing block for the position:fixed
        // vault/confirm sheets rendered inside it — clipping them INTO the card
        // (overflow-hidden) instead of covering the screen.
        animate={reduceMotion ? { opacity: 1 } : { opacity: 1, transform: 'translateY(0px) scale(1)', transitionEnd: { transform: 'none' } }}
        exit={
          reduceMotion
            ? { opacity: 0, transition: { duration: 0.15 } }
            : { opacity: 0, transform: 'translateY(12px) scale(0.96)', transition: { duration: 0.15, ease: EASE_OUT } }
        }
        transition={{ duration: 0.2, ease: EASE_OUT }}
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between p-4 border-b border-border">
          <Button variant="secondary" size="sm" className="w-12 px-0!" aria-label={t('app.close')} onClick={requestClose}>
            <Icon name="close" size={20} />
          </Button>
          <h2 className="text-base font-extrabold text-text">
            {/* On the success step the big celebratory heading below already
                says "voucher added" — repeating it here as the modal title
                too made it appear twice on the same screen. */}
            {isEdit ? t('form.edit.voucher') : (step === STEP_SUCCESS ? '' : t('form.add.voucher'))}
          </h2>
          {/* Step dots (add mode, input steps only) */}
          {!showAll && step !== STEP_SUCCESS ? (
            <div className="flex items-center gap-1">
              {INPUT_STEPS.map(s => (
                <span key={s} className={`h-1.5 rounded-full transition-[width,background-color] duration-200 ease-out-strong ${s === step ? 'w-4 bg-primary' : s < step ? 'w-1.5 bg-primary/50' : 'w-1.5 bg-border'}`} />
              ))}
            </div>
          ) : <span className="w-9" />}
        </div>

        {/* Camera Scanner */}
        {showScanner && (
          <div className="p-4 bg-gray-900 border-b border-border relative">
            <div id={scannerDivId} className="w-full rounded-xl overflow-hidden" />
            <Button size="sm" variant="danger" fullWidth className="mt-2" onClick={stopScanner} type="button">
              {t('app.close')}
            </Button>
          </div>
        )}

        {/* ── Success step (add mode) ── */}
        {!showAll && step === STEP_SUCCESS ? (
          /* Rare, high-emotion moment — the one place the delight budget applies:
             springy ring, drawn checkmark, then the text/card stagger in. */
          <div className="flex-1 overflow-y-auto p-6 text-center flex flex-col items-center justify-center">
            <motion.div
              className="w-24 h-24 rounded-full bg-primary-light flex items-center justify-center mb-5"
              initial={reduceMotion ? { opacity: 0 } : { opacity: 0, transform: 'scale(0.6)' }}
              animate={reduceMotion ? { opacity: 1 } : { opacity: 1, transform: 'scale(1)' }}
              transition={reduceMotion ? { duration: 0.15 } : SPRING}
            >
              <div className="w-16 h-16 rounded-full bg-primary flex items-center justify-center">
                <svg width={38} height={38} viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <motion.path
                    d="M5 12.5l4.5 4.5L19 7.5"
                    stroke="#fff" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round"
                    initial={reduceMotion ? { pathLength: 1 } : { pathLength: 0 }}
                    animate={{ pathLength: 1 }}
                    transition={{ duration: 0.3, delay: 0.15, ease: 'easeOut' }}
                  />
                </svg>
              </div>
            </motion.div>
            <motion.h3
              className="text-xl font-black text-text mb-1"
              initial={reduceMotion ? { opacity: 0 } : { opacity: 0, transform: 'translateY(8px)' }}
              animate={{ opacity: 1, transform: 'translateY(0px)' }}
              transition={{ duration: 0.25, delay: 0.06, ease: EASE_OUT }}
            >
              {t('voucher.added')}
            </motion.h3>
            {savedSummary && (
              <motion.div
                className="mt-5 w-full bg-surface border border-border rounded-card shadow-card p-4 flex items-center gap-3 text-right"
                initial={reduceMotion ? { opacity: 0 } : { opacity: 0, transform: 'translateY(8px)' }}
                animate={{ opacity: 1, transform: 'translateY(0px)' }}
                transition={{ duration: 0.25, delay: 0.12, ease: EASE_OUT }}
              >
                <div className="w-12 h-12 rounded-2xl bg-primary flex items-center justify-center text-white font-extrabold">{savedSummary.store.charAt(0)}</div>
                <div className="flex-1">
                  <div className="text-sm font-bold text-text">{savedSummary.store}</div>
                  <div className="text-xs text-text3">{t('checkout.current.balance')}</div>
                </div>
                <div className="text-lg font-black text-text">₪{savedSummary.balance.toLocaleString('he-IL')}</div>
              </motion.div>
            )}
          </div>
        ) : (
          /* ── Form body ── */
          /* Enter/Go on the keyboard advances the wizard instead of submitting the
             whole form from step 1 (which errored about a field not yet shown). */
          <form
            onSubmit={e => {
              e.preventDefault()
              if (!showAll && step !== STEP_DETAILS) goNext()
              else handleSubmit()
            }}
            className="overflow-y-auto flex-1 p-4"
          >
            {/* Direction-aware step slide (add mode): the next step drifts in from the
                side you're heading toward — RTL, so "forward" enters from the left. */}
            <motion.div
              key={showAll ? 'edit' : step}
              className="space-y-4"
              initial={
                !mountedRef.current || showAll || reduceMotion
                  ? false
                  : { opacity: 0, transform: `translateX(${stepDirRef.current > 0 ? -28 : 28}px)` }
              }
              animate={{ opacity: 1, transform: 'translateX(0px)' }}
              transition={{ duration: 0.22, ease: EASE_DRAWER }}
            >
            {/* Step titles (add mode) */}
            {!showAll && (
              <div className="text-center mb-1">
                <p className="text-lg font-extrabold text-text">
                  {step === STEP_STORE ? t('form.store') : step === STEP_CODE ? t('form.code') : step === STEP_BALANCE ? t('form.amount') : step === STEP_EXPIRY ? t('form.expiry') : t('form.more.details')}
                </p>
              </div>
            )}

            {/* Quick-fill the whole form from an SMS/text or a photo (add mode only) */}
            {show(STEP_STORE) && !isEdit && (
              <div>
                <input ref={imageInputRef} type="file" accept="image/*" className="hidden" onChange={handleImagePick} />
                {!showSmsPaste ? (
                  <div className="grid grid-cols-2 gap-2">
                    <Button variant="secondary" size="sm" type="button" onClick={() => imageInputRef.current?.click()} disabled={analyzingImage}>
                      {analyzingImage
                        ? <><Icon name="progress_activity" size={18} className="animate-spin" aria-hidden /> {t('form.scan.analyzing')}</>
                        : <><Icon name="photo_camera" size={18} aria-hidden /> {t('form.scan.photo')}</>}
                    </Button>
                    <Button variant="secondary" size="sm" type="button" onClick={() => setShowSmsPaste(true)}>
                      <Icon name="content_paste" size={18} aria-hidden /> {t('form.sms.cta.short')}
                    </Button>
                  </div>
                ) : (
                  <div className="rounded-2xl border border-border bg-bg p-3 space-y-2">
                    <label htmlFor="vf-sms" className="text-sm font-medium text-text2 block">{t('form.sms.label')}</label>
                    <textarea
                      id="vf-sms" value={smsText} onChange={e => setSmsText(e.target.value)}
                      rows={4} autoFocus placeholder={t('form.sms.placeholder')}
                      className={`${inputCls} resize-none`}
                    />
                    <div className="flex gap-2">
                      <Button size="sm" className="flex-1" type="button" onClick={applySms} disabled={!smsText.trim()}>
                        {t('form.sms.analyze')}
                      </Button>
                      <Button variant="secondary" size="sm" type="button" onClick={() => { setShowSmsPaste(false); setSmsText('') }}>
                        {t('app.cancel')}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Store */}
            {show(STEP_STORE) && (
              <div ref={storeFieldRef}>
                <label htmlFor="vf-store" className="text-sm font-medium text-text2 mb-1 block">{t('form.store')} *</label>
                <div className="relative">
                  <TextField size="lg" className="w-full" value={storeSearch} onValueChange={v => { setStoreSearch(v); setStoreName(v); setShowStoreDropdown(true) }} id="vf-store" type="text" onFocus={() => setShowStoreDropdown(true)} placeholder={t('form.store.placeholder')} aria-autocomplete="list" aria-expanded={showStoreDropdown && !!storeSearch} autoFocus={!showAll} />
                  {showStoreDropdown && storeSearch && (
                    /* In normal flow (not absolutely positioned) so the modal card GROWS
                       to fit several suggestion rows — an overlay list used to hide below
                       the fold with no visual hint that it (or its scrollbar) exists. */
                    <GlassCard blur={8} tint={0.8} className="mt-2 w-full rounded-3xl">
                    <div className="max-h-60 overflow-y-auto overscroll-contain p-1.5">
                      {filteredStores.slice(0, 12).map(s => (
                        <button key={s.id} type="button" onClick={() => { setStoreName(s.name); setStoreSearch(s.name); setShowStoreDropdown(false) }} className="w-full rounded-2xl text-right px-3.5 py-2.5 text-sm hover:bg-black/5 dark:hover:bg-white/10 text-text">
                          {s.name}
                        </button>
                      ))}
                      {catalogStatus === 'loading' && filteredStores.length === 0 && (
                        <p role="status" className="px-3.5 py-2.5 text-sm text-text3">{t('form.stores.loading')}</p>
                      )}
                      {catalogStatus === 'error' && (
                        <button type="button" onClick={reloadCatalog} className="w-full rounded-2xl text-right px-3.5 py-2.5 text-sm text-warning hover:bg-black/5 dark:hover:bg-white/10 flex items-center gap-2">
                          <Icon name="refresh" size={16} /> {t('form.stores.error')}
                        </button>
                      )}
                      <button type="button" onClick={handleAddStore} className="w-full rounded-2xl text-right px-3.5 py-2.5 text-sm font-semibold text-primary hover:bg-primary-light/60 flex items-center gap-2">
                        <Icon name="add" size={16} /> {t('form.store.add.new', { name: storeSearch })}
                      </button>
                    </div>
                    </GlassCard>
                  )}
                </div>
              </div>
            )}

            {/* Code + Camera */}
            {show(STEP_CODE) && (
              <div>
                <label htmlFor="vf-code" className="text-sm font-medium text-text2 mb-1 block">{t('form.code')} *</label>
                <div className="flex gap-2">
                  <TextField size="lg" className="w-full flex-1" inputClassName="font-mono" value={isEncryptedField(code) && !isVaultUnlocked ? '' : code} onValueChange={v => setCode(v)} id="vf-code" type="text" disabled={isEncryptedField(code) && !isVaultUnlocked} placeholder={isEncryptedField(code) && !isVaultUnlocked ? t('form.code.encrypted.placeholder') : t('form.code.placeholder')} autoFocus={!showAll} dir="ltr" />
                  <Button variant={showScanner ? 'danger' : 'secondary'} type="button" className="w-12 px-0!" onClick={showScanner ? stopScanner : startScanner} aria-label={showScanner ? t('app.close') : t('form.scan.barcode')}>
                    <Icon name={showScanner ? 'close' : 'barcode_scanner'} size={20} aria-hidden />
                  </Button>
                </div>
                {duplicateVoucher && (
                  <div className="mt-2 flex items-start gap-2 bg-warning/10 border border-warning/30 rounded-2xl px-3 py-2.5">
                    <Icon name="warning" size={16} color="var(--c-warning)" className="mt-0.5" />
                    <p className="text-xs text-warning font-medium">
                      {t('form.dup.msg', { store: duplicateVoucher.store_name })}
                    </p>
                  </div>
                )}
              </div>
            )}

            {/* Kind + currency — chosen once, above the fields it reshapes */}
            {show(STEP_BALANCE) && (
              <VoucherKindPicker amountUnit={amountUnit} setAmountUnit={setAmountUnit} />
            )}

            {/* Amount/Item + Balance / Usage */}
            {show(STEP_BALANCE) && (
              <div className="grid grid-cols-2 gap-3">
                {amountUnit === 'פריט' ? (
                  <>
                    <div className="col-span-2">
                      <label htmlFor="vf-item-name" className="text-sm font-medium text-text2 mb-1 block">{t('log.field.item_name')} *</label>
                      <TextField size="lg" className="w-full" value={itemName} onValueChange={v => setItemName(v)} id="vf-item-name" type="text" placeholder={t('form.item.name.placeholder')} dir="rtl" />
                    </div>
                    <div>
                      <label className="text-sm font-medium text-text2 mb-1 block">{t('form.item.value')} <span className="text-text3 font-normal text-xs">({t('form.optional')})</span></label>
                      <div className="flex items-center gap-2"><span className="text-sm text-text3 shrink-0">₪</span>
                        <TextField size="lg" className="w-full" value={amount} onValueChange={v => setAmount(v)} type="number" inputMode="decimal" placeholder="0" min="0" dir="ltr" />
                      </div>
                    </div>
                    <div>
                      <label className="text-sm font-medium text-text2 mb-1 block">{t('form.actual.cost')}</label>
                      <div className="flex items-center gap-2"><span className="text-sm text-text3 shrink-0">₪</span>
                        <TextField size="lg" className="w-full" value={actualCost} onValueChange={v => setActualCost(v)} type="number" inputMode="decimal" placeholder="0" min="0" dir="ltr" />
                      </div>
                      {actualCost && parseFloat(actualCost) > 0 && parseFloat(amount) > 0 && (
                        <p className="text-xs mt-1 text-text3">{t('form.value.summary', { pct: ((parseFloat(actualCost) / parseFloat(amount)) * 100).toFixed(0), cost: parseFloat(actualCost).toLocaleString('he-IL') })}</p>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div>
                      <label htmlFor="vf-amount" className="text-sm font-medium text-text2 mb-1 block">{t('form.voucher.value', { unit: amountUnit })}</label>
                      <TextField size="lg" className="w-full" value={amount} onValueChange={v => setAmount(v)} id="vf-amount" type="number" inputMode="decimal" placeholder="0" dir="ltr" />
                    </div>
                    {voucher ? (
                      <div>
                        <label htmlFor="vf-usage" className="text-sm font-medium text-text2 mb-1 block">{t('form.usage.amount')}</label>
                        <TextField size="lg" className="w-full" value={usageAmount} onValueChange={v => setUsageAmount(v)} id="vf-usage" type="number" inputMode="decimal" placeholder="0" min="0" max={voucher.balance} dir="ltr" />
                        {(() => {
                          const used = parseFloat(usageAmount) || 0
                          const newBal = Math.max(0, (voucher.balance ?? 0) - used)
                          return used > 0 ? (
                            <p className={`text-xs mt-1 font-medium ${newBal <= 0 ? 'text-error' : 'text-success'}`}>{t('form.new.balance', { balance: newBal.toLocaleString('he-IL') })}</p>
                          ) : (
                            <p className="text-xs mt-1 text-text3">{t('form.balance.current', { balance: (voucher.balance ?? 0).toLocaleString('he-IL') })}</p>
                          )
                        })()}
                        {(parseFloat(usageAmount) || 0) > 0 && (
                          <TextField size="lg" className="mt-2 w-full" inputClassName="text-sm" value={storeUsedInput} onValueChange={v => setStoreUsedInput(v)} type="text" placeholder={t('gift.placeholder.store_used')} dir="rtl" />
                        )}
                      </div>
                    ) : (
                      <div>
                        <label className="text-sm font-medium text-text2 mb-1 block">{t('form.actual.cost')}</label>
                        <div className="flex items-center gap-2"><span className="text-sm text-text3 shrink-0">₪</span>
                          <TextField size="lg" className="w-full" value={actualCost} onValueChange={v => setActualCost(v)} type="number" inputMode="decimal" placeholder="0" min="0" dir="ltr" />
                        </div>
                        {actualCost && parseFloat(actualCost) > 0 && parseFloat(amount) > 0 && (
                          <p className="text-xs mt-1 text-text3">{t('form.value.summary', { pct: ((parseFloat(actualCost) / parseFloat(amount)) * 100).toFixed(0), cost: parseFloat(actualCost).toLocaleString('he-IL') })}</p>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {/* Actual cost — edit mode, non-item (item mode includes it above) */}
            {show(STEP_BALANCE) && voucher && amountUnit !== 'פריט' && (
              <div>
                <label className="text-sm font-medium text-text2 mb-1 block">{t('form.actual.cost')}</label>
                <div className="flex items-center gap-2"><span className="text-sm text-text3 shrink-0">₪</span>
                  <TextField size="lg" className="w-full" value={actualCost} onValueChange={v => setActualCost(v)} type="number" inputMode="decimal" placeholder="0" min="0" dir="ltr" />
                </div>
                {actualCost && parseFloat(actualCost) > 0 && parseFloat(amount) > 0 && (
                  <p className="text-xs mt-1 text-text3">{t('form.value.summary', { pct: ((parseFloat(actualCost) / parseFloat(amount)) * 100).toFixed(0), cost: parseFloat(actualCost).toLocaleString('he-IL') })}</p>
                )}
              </div>
            )}

            {/* Expiry */}
            {show(STEP_EXPIRY) && (
              <div>
                <label htmlFor="vf-expiry" className="text-sm font-medium text-text2 mb-1 block">{t('form.expiry')}</label>
                <DateField
                  id="vf-expiry"
                  size="lg"
                  ariaLabel={t('form.expiry')}
                  value={expiryDate}
                  onChange={iso => { setExpiryDate(iso); setDisplayDate(isoToDisplay(iso)) }}
                  onTextChange={setDisplayDate}
                />
                <div className="flex gap-1.5 mt-2">
                  {[{ label: t('form.expiry.plus1'), years: 1 }, { label: t('form.expiry.plus2'), years: 2 }, { label: t('form.expiry.plus5'), years: 5 }].map(({ label, years }) => (
                    <Button key={years} variant="secondary" size="sm" type="button" className="flex-1" onClick={() => { const d = new Date(); d.setFullYear(d.getFullYear() + years); const iso = d.toISOString().split('T')[0]; setExpiryDate(iso); setDisplayDate(isoToDisplay(iso)) }}>
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            )}

            {/* ── Additional details (step 5 / always in edit) ── */}
            {show(STEP_DETAILS) && (
              <div className="space-y-4">
                {!showAll && <p className="text-xs text-text3 text-center">{t('form.more.details.hint')}</p>}

                {/* E2EE toggle */}
                <div className={`w-full flex items-center justify-between gap-3 px-4 py-3 rounded-2xl border transition ${e2eeEnabled ? 'bg-indigo-50 border-indigo-200' : 'bg-bg border-border'}`}>
                  <div className="flex items-center gap-2">
                    <Icon name="shield" size={16} color={e2eeEnabled ? '#4f46e5' : 'var(--c-text3)'} />
                    <div className="text-right">
                      <p className={`text-sm font-medium ${e2eeEnabled ? 'text-indigo-700' : 'text-text'}`}>{t('form.encrypt')}</p>
                      <p className="text-xs text-text3">{t('form.encrypt.desc')}</p>
                    </div>
                  </div>
                  <Switch checked={e2eeEnabled} onChange={() => handleToggleE2EE()} ariaLabel={t('form.encrypt')} />
                </div>

                {/* CVV */}
                <div>
                  <label htmlFor="vf-cvv" className="text-sm font-medium text-text2 mb-1 block">CVV</label>
                  <TextField size="lg" className="w-full" inputClassName="font-mono" value={isEncryptedField(cvv) && !isVaultUnlocked ? '' : cvv} onValueChange={v => setCvv(v)} id="vf-cvv" type="text" disabled={isEncryptedField(cvv) && !isVaultUnlocked} placeholder={isEncryptedField(cvv) && !isVaultUnlocked ? t('form.cvv.encrypted.placeholder') : t('form.optional')} dir="ltr" />
                </div>

                {/* Source */}
                <div>
                  <label className="text-sm font-medium text-text2 mb-1 block">{t('form.source')}</label>
                  <TextField size="lg" className="w-full" value={source} onValueChange={v => setSource(v)} type="text" placeholder={t('form.source.placeholder')} />
                </div>

                {/* Link + operator */}
                <div>
                  <label className="text-sm font-medium text-text2 mb-1 flex items-center gap-1.5"><Icon name="link" size={14} /> {t('form.link')}</label>
                  <div className="flex gap-1.5">
                    <TextField size="lg" className="w-full flex-1 min-w-0" value={link} onValueChange={v => setLink(v)} type="url" placeholder="https://..." dir="ltr" />
                    <OperatorMenu operators={operators} loaded={operatorsLoaded} onOpen={loadOperators} onPick={setLink} emptyLabel={t('form.operator.none')} />
                  </div>
                </div>

                {/* Categories */}
                <div>
                  <label className="text-sm font-medium text-text2 mb-2 block">{t('form.categories')}</label>
                  <div className="flex flex-wrap gap-2 items-center">
                    {selectedCats.map(name => {
                      const cat = categories.find(c => c.name === name)
                      return (
                        <Button key={name} size="xs" type="button" onClick={() => toggleCat(name)}>
                          {cat?.emoji} {name}
                        </Button>
                      )
                    })}
                    <Button variant="secondary" size="xs" type="button" onClick={() => setShowCatDropdown(prev => !prev)}>
                      <Icon name="add" size={14} /> {showCatDropdown ? t('app.close') : t('form.categories.edit')}
                    </Button>
                  </div>
                  {showCatDropdown && (
                    <div className="mt-2 p-3 border border-border rounded-2xl bg-bg flex flex-wrap gap-2">
                      {categories.map(cat => (
                        <Button key={cat.id} size="xs" type="button" variant={selectedCats.includes(cat.name) ? 'primary' : 'secondary'} onClick={() => toggleCat(cat.name)}>
                          {cat.emoji} {cat.name}
                        </Button>
                      ))}
                      <Button variant="secondary" size="xs" type="button" onClick={() => setShowCatInput(!showCatInput)}>
                        <Icon name="add" size={14} /> {t('form.categories.add')}
                      </Button>
                      {showCatInput && (
                        <div className="w-full flex gap-2 mt-1">
                          <TextField size="md" className="flex-1 min-w-0" inputClassName="text-base" value={newCatName} onValueChange={val => setNewCatName(val)} type="text" placeholder={t('form.categories.new.placeholder')} />
                          <Button size="sm" type="button" onClick={handleAddCat}>{t('app.add')}</Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Tags */}
                <div className="relative">
                  <label className="text-sm font-medium text-text2 mb-1 block flex items-center gap-1"><Icon name="sell" size={14} /> {t('form.tags')}</label>
                  <TextField size="lg" className="w-full" value={tags} onValueChange={v => { setTags(v); setShowTagSuggestions(true) }} type="text" onFocus={() => setShowTagSuggestions(true)} onBlur={() => setTimeout(() => setShowTagSuggestions(false), 150)} placeholder={t('form.tags.placeholder')} />
                  {showTagSuggestions && tagSuggestions.length > 0 && (
                    <GlassCard blur={8} tint={0.8} className="absolute z-20 w-full mt-1 rounded-3xl">
                      <div className="p-1.5">
                        {tagSuggestions.map(tag => (
                          <button key={tag} type="button" onMouseDown={() => addTagSuggestion(tag)} className="w-full rounded-2xl text-right px-3.5 py-2 text-sm hover:bg-black/5 dark:hover:bg-white/10 flex items-center gap-2 text-text">
                            <Icon name="sell" size={12} color="var(--c-text3)" /> {tag}
                          </button>
                        ))}
                      </div>
                    </GlassCard>
                  )}
                  {existingTags.length > 0 && currentTagInput === '' && (
                    <div className="flex flex-wrap gap-1 mt-2">
                      {existingTags.filter(tg => !addedTagsList.includes(tg)).slice(0, 8).map(tag => (
                        <Button variant="secondary" size="xs" key={tag} type="button" onClick={() => { const current = tags.trim(); setTags(current ? current + ', ' + tag + ', ' : tag + ', ') }}>
                          +{tag}
                        </Button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Notes */}
                <div>
                  <label className="text-sm font-medium text-text2 mb-1 block">{t('form.notes')}</label>
                  <textarea value={notes} onChange={e => setNotes(e.target.value)} placeholder={t('form.notes.placeholder')} rows={3} className={`${inputCls} resize-none`} />
                </div>

                {/* Lock voucher */}
                <div className={`rounded-2xl border-2 p-4 transition ${isLocked ? 'border-warning/40 bg-warning/10' : 'border-border bg-bg'}`}>
                  <div className="w-full flex items-center justify-between">
                    <div className="flex items-center gap-2.5">
                      <Icon name="lock" size={16} color={isLocked ? 'var(--c-warning)' : 'var(--c-text3)'} />
                      <span className={`text-sm font-medium ${isLocked ? 'text-warning' : 'text-text2'}`}>{t('checkout.menu.lock')}</span>
                      {isLocked && <span className="text-xs bg-warning/20 text-warning px-2 py-0.5 rounded-full font-medium">{t('checkout.badge.active')}</span>}
                    </div>
                    <Switch checked={isLocked} onChange={setIsLocked} ariaLabel={t('checkout.menu.lock')} />
                  </div>
                  <p className="text-xs text-text3 mt-1 mr-6">{t('form.lock.hint')}</p>
                  {isLocked && (
                    <div className="mt-3">
                      <label className="text-xs font-medium text-warning mb-1 block">{t('checkout.lock.reason.label')}</label>
                      <textarea value={lockReason} onChange={e => setLockReason(e.target.value)} placeholder={t('form.lock.reason.placeholder')} rows={2} className="w-full px-4 py-3 border border-warning/30 rounded-2xl text-base bg-surface text-text focus:outline-hidden focus:ring-2 focus:ring-warning/40 resize-none" />
                    </div>
                  )}
                </div>
              </div>
            )}
            </motion.div>
          </form>
        )}

        {/* Footer */}
        <div className="p-4 border-t border-border safe-area-bottom">
          {showAll ? (
            <Button fullWidth onClick={() => handleSubmit()} disabled={loading}>
              {loading ? t('app.saving') : t('app.save')}
            </Button>
          ) : step === STEP_SUCCESS ? (
            <div className="space-y-2">
              {savedSummary?.id && (
                <Button fullWidth onClick={() => { onClose(); navigate(`/checkout/${savedSummary.id}`) }}>
                  {t('form.view.voucher')}
                </Button>
              )}
              <div className="flex gap-2">
                <Button variant="secondary" className="flex-1 text-primary border-primary/40" onClick={resetForm}>{t('form.add.another')}</Button>
                <Button className="flex-1" variant={savedSummary?.id ? 'secondary' : 'primary'} onClick={onClose}>{t('form.done')}</Button>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              <div className="flex gap-2">
                {step !== STEP_STORE && (
                  <Button variant="secondary" onClick={goBack}>{t('form.back')}</Button>
                )}
                {step === STEP_DETAILS ? (
                  <Button key="submit" className="flex-1" onClick={() => handleSubmit()} disabled={loading}>
                    {loading ? t('app.saving') : t('form.add.voucher')}
                  </Button>
                ) : (
                  <Button key="next" className="flex-1" onClick={goNext}>{t('form.next')}</Button>
                )}
              </div>
              {/* Once the two required fields are in, let the user save immediately
                  instead of tapping through the remaining optional steps. */}
              {!isEdit && step !== STEP_DETAILS && storeName.trim() && code.trim() && (
                <Button variant="secondary" fullWidth onClick={() => { if (validateStep(step)) handleSubmit() }} disabled={loading}>
                  {loading ? t('app.saving') : t('form.save.now')}
                </Button>
              )}
            </div>
          )}
        </div>

        {/* Vault gate — the shared unlock/setup sheets. NOTE: onClose must NOT
            clear pendingSubmitAfterUnlock directly — on success that killed the
            automatic "save after unlock", leaving users tapping save into the
            gate forever. handleVaultGateClosed defers, checks whether the vault
            actually opened, and otherwise offers saving without encryption. */}
        <VaultUnlockSheet
          open={showVaultUnlock}
          onClose={handleVaultGateClosed}
          onUnlocked={() => setE2eeEnabled(true)}
          contextLabel={t('form.vault.context')}
          skipLabel={t('form.plain.fallback.confirm')}
          onSkip={pendingSubmitAfterUnlock ? handleSkipEncryption : undefined}
        />
        <VaultSetupSheet
          open={showVaultSetup}
          onClose={handleVaultGateClosed}
          onDone={() => setE2eeEnabled(true)}
          skipLabel={t('form.plain.fallback.confirm')}
          onSkip={pendingSubmitAfterUnlock ? handleSkipEncryption : undefined}
        />

        <AnimatePresence>
          {showPlainFallback && (
            <ConfirmDialog
              title={t('form.plain.fallback.title')}
              message={t('form.plain.fallback.message')}
              confirmLabel={t('form.plain.fallback.confirm')}
              cancelLabel={t('form.plain.fallback.cancel')}
              onConfirm={() => {
                setShowPlainFallback(false)
                plainOverrideRef.current = true
                handleSubmit()
              }}
              onCancel={() => setShowPlainFallback(false)}
            />
          )}
        </AnimatePresence>

        <AnimatePresence>
          {showDiscardConfirm && (
            <ConfirmDialog
              title={t('form.discard.title')}
              message={t('form.discard.message')}
              danger
              confirmLabel={t('form.discard.confirm')}
              cancelLabel={t('form.discard.cancel')}
              onConfirm={() => { setShowDiscardConfirm(false); onClose() }}
              onCancel={() => setShowDiscardConfirm(false)}
            />
          )}
        </AnimatePresence>
      </motion.div>
    </motion.div>
  )
}

/**
 * Voucher-kind + currency selector.
 *
 * This replaces a single tiny dropdown chip that listed ['₪','$','€','אחר','פריט']
 * together. That conflated two unrelated decisions — which currency the value is in,
 * and whether the voucher is a money amount at all — behind one 12px control, so
 * picking "פריט" silently rebuilt the whole step and there was no way to tell that
 * was going to happen. Now the kind is an explicit two-way segmented control, and
 * currency only appears when it's actually relevant.
 */
function VoucherKindPicker({ amountUnit, setAmountUnit }: {
  amountUnit: AmountUnit
  setAmountUnit: (u: AmountUnit) => void
}) {
  const { t } = useT()
  const isItem = amountUnit === 'פריט'

  const KINDS = [
    { key: 'amount' as const, label: t('form.kind.amount'), icon: 'payments',            active: !isItem },
    { key: 'item'   as const, label: t('form.kind.item'), icon: 'inventory_2',      active: isItem  },
  ]

  return (
    <div className="space-y-2">
      <GlassTabs
        className="w-full"
        aria-label={t('form.kind.amount')}
        value={isItem ? 'item' : 'amount'}
        onValueChange={(v: string) => setAmountUnit(v === 'item' ? 'פריט' : '₪')}
        options={KINDS.map(k => ({ value: k.key, label: k.label, icon: <Icon name={k.icon} size={18} /> }))}
      />

      {/* The old $/€/אחר currency picker was removed: the selection was never saved
          (no currency field exists), so foreign-currency vouchers displayed and
          summed as shekels. Re-add only together with a real currency column. */}
    </div>
  )
}
