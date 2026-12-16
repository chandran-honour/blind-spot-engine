'use client'

import { useEffect, useRef, useState } from 'react'
import { parse } from 'partial-json'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { ResultsPanel } from '@/components/results-panel'
import { AudienceModeSelector } from '@/components/audience-mode-selector'
import { cn } from '@/lib/utils'
import { isProductAnalysisComplete } from '@/lib/analysis-guards'
import {
  buildContextString,
  type AudienceMode,
  type ContextFields,
  type ProductAnalysis,
} from '@/types/blind-spot'
import { getLoadingMessage, getLoadingPhase } from '@/lib/loading-phase'

const EMPTY_CONTEXT_FIELDS: ContextFields = {
  targetMarket: '',
  stageOfDevelopment: '',
  teamConstraints: '',
  validated: '',
}

/**
 * Samples for the "See it work on an example" button, one per audience mode, so visitors can see
 * real output without inventing an idea.
 */
const EXAMPLES: Record<
  AudienceMode,
  { label: string; productIdea: string; context: ContextFields }
> = {
  startup: {
    label: 'an AI dental practice assistant',
    productIdea:
      'An AI Dental Practice Assistant.\nAutomates patient intake and generates treatment summaries from consultations.',
    context: {
      targetMarket: 'Independent dental clinics in the UK',
      stageOfDevelopment: 'Early discovery with concept mockups prepared',
      teamConstraints:
        'Small team with limited clinical advisor time and no spare capacity for deep integration with clinic patient record systems yet',
      validated: 'Demand signal from dentist interviews for faster intake workflows',
    },
  },
  enterprise: {
    label: 'an internal product intake portal',
    productIdea:
      'An internal product intake portal.\nGives teams across the business one place to submit product requests, with a standard template and a triage workflow for the product team.',
    context: {
      targetMarket: 'Product, sales and operations teams in a large organisation',
      stageOfDevelopment: 'Discovery; requests currently arrive by email, Slack and spreadsheets',
      teamConstraints:
        'Small product ops team; must work alongside existing Jira and Confluence rather than replace them',
      validated: 'Product leads report that triaging scattered requests takes too long',
    },
  },
}

const contextFieldClassName =
  'bg-input/80 border-input text-foreground placeholder:text-muted-foreground focus-visible:ring-ring/50 focus-visible:border-ring text-sm'

/** Align with Vercel route maxDuration so long Claude runs do not abort mid-body. */
const ANALYSIS_TIMEOUT_MS = 120_000

/** Throttle progressive setResult on touch devices to avoid Android re-render jank. */
const COARSE_POINTER_STREAM_UI_MS = 200

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError'
}

function isNetworkFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (err.name === 'TypeError') return true
  const msg = err.message.toLowerCase()
  return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('load failed')
}

export function BlindSpotForm() {
  const productIdeaRef = useRef<HTMLTextAreaElement>(null)
  const runInFlightRef = useRef(false)
  const lastRunAtRef = useRef(0)

  const audienceModeRef = useRef<AudienceMode>('startup')
  const contextFieldsRef = useRef<ContextFields>(EMPTY_CONTEXT_FIELDS)
  const isLoadingRef = useRef(false)
  const prevIsLoadingRef = useRef(false)

  const [audienceMode, setAudienceMode] = useState<AudienceMode>('startup')
  const [contextFields, setContextFields] = useState<ContextFields>(EMPTY_CONTEXT_FIELDS)
  const [isLoading, setIsLoading] = useState(false)
  const [result, setResult] = useState<Partial<ProductAnalysis> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [validationError, setValidationError] = useState<string | null>(null)
  /** Tracks whether the (uncontrolled) idea box has text, so "See it work on an example" never overwrites a draft. */
  const [hasIdeaText, setHasIdeaText] = useState(false)

  audienceModeRef.current = audienceMode
  contextFieldsRef.current = contextFields
  isLoadingRef.current = isLoading

  // Placeholders and the "See it work on an example" sample follow the selected audience mode.
  const example = EXAMPLES[audienceMode]

  // Only offer the example while nothing has been typed, so a mis-tap can't replace a draft.
  const showTryExample =
    !hasIdeaText && Object.values(contextFields).every((v) => v.trim() === '')

  const loadingMessage = isLoading ? getLoadingMessage(getLoadingPhase(result)) : ''

  const focusProductIdea = () => {
    productIdeaRef.current?.focus()
  }

  const scrollProductIdeaIntoView = () => {
    productIdeaRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }

  const scrollResultsIntoView = () => {
    if (typeof window === 'undefined') return
    window.setTimeout(() => {
      document.getElementById('analysis-results')?.scrollIntoView({
        block: 'center',
        behavior: 'smooth',
      })
    }, 300)
  }

  const handleRetry = () => {
    setError(null)
    setResult(null)
    focusProductIdea()
  }

  const updateContextField = (key: keyof ContextFields, value: string) => {
    setContextFields((prev) => ({ ...prev, [key]: value }))
  }

  const readProductIdea = (): string => {
    const fromRef = productIdeaRef.current?.value ?? ''
    if (fromRef.trim()) return fromRef.trim()

    const byId = document.getElementById('product-idea')
    if (byId instanceof HTMLTextAreaElement && byId.value.trim()) {
      return byId.value.trim()
    }

    return ''
  }

  const applyAnalysisText = (fullText: string) => {
    let trimmed = fullText.trim()
    if (!trimmed) {
      throw new Error('The analysis returned no results. Please try again.')
    }

    // The model is occasionally wrapping its JSON response in a markdown code
    // fence (```json ... ```) despite being told not to. Strip a leading
    // ```[json] and trailing ``` before attempting to parse, so a fenced
    // response doesn't hard-fail JSON.parse / the partial-json fallback.
    if (trimmed.startsWith('```')) {
      trimmed = trimmed
        .replace(/^```[a-zA-Z]*\s*/, '')
        .replace(/```\s*$/, '')
        .trim()
    }

    let parsed: Partial<ProductAnalysis> | null = null
    try {
      parsed = JSON.parse(trimmed) as Partial<ProductAnalysis>
    } catch {
      parsed = parse(trimmed) as Partial<ProductAnalysis>
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Could not read the analysis response. Please try again.')
    }

    setResult(parsed)
  }

  const executeAnalysis = async (productIdeaValue: string) => {
    const context = buildContextString(contextFieldsRef.current)
    const throttleUiMs =
      typeof window !== 'undefined' && window.matchMedia('(pointer: coarse)').matches
        ? COARSE_POINTER_STREAM_UI_MS
        : 0

    const controller = new AbortController()
    const timeoutId = window.setTimeout(() => controller.abort(), ANALYSIS_TIMEOUT_MS)

    try {
      const response = await fetch('/api/analyze', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          product_idea: productIdeaValue,
          audience_mode: audienceModeRef.current,
          context,
        }),
        signal: controller.signal,
      })

      if (!response.ok) {
        let detail = ''
        try {
          const errBody = (await response.json()) as { error?: string }
          if (errBody?.error) detail = `: ${errBody.error}`
        } catch {
          // Non-JSON error body
        }
        throw new Error(`The analysis failed (${response.status})${detail}. Please try again.`)
      }

      if (!response.body) {
        const fullText = await response.text()
        applyAnalysisText(fullText)
        return
      }

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let fullText = ''
      let lastUiAt = 0

      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            fullText += decoder.decode()
            break
          }
          fullText += decoder.decode(value, { stream: true })

          const now = Date.now()
          if (throttleUiMs > 0 && now - lastUiAt < throttleUiMs) {
            continue
          }

          try {
            const parsed = parse(fullText) as Partial<ProductAnalysis>
            if (parsed && typeof parsed === 'object') {
              setResult(parsed)
              lastUiAt = now
            }
          } catch {
            // Unparseable chunk — continue streaming
          }
        }

        applyAnalysisText(fullText)
      } catch (streamErr) {
        if (fullText.trim()) {
          try {
            applyAnalysisText(fullText)
            return
          } catch {
            // Fall through to stream error
          }
        }
        throw streamErr
      }
    } catch (err) {
      let message = 'Something went wrong. Please try again.'
      let errorType: 'timeout' | 'network' | 'error' = 'error'
      if (isAbortError(err)) {
        message =
          'The analysis timed out before it finished. Please try again — on mobile, keep this tab open while it runs.'
        errorType = 'timeout'
      } else if (isNetworkFetchError(err)) {
        message =
          'The connection dropped before the analysis finished. Check your network, keep this tab open, and try again.'
        errorType = 'network'
      } else if (err instanceof Error) {
        message = err.message
      }
      setError(message)
      pendo.track('analysis_failed', {
        audience_mode: audienceModeRef.current,
        error_type: errorType,
        error_message: message,
      })
      scrollResultsIntoView()
      console.error('Analysis error:', err)
    } finally {
      window.clearTimeout(timeoutId)
      isLoadingRef.current = false
      setIsLoading(false)
      runInFlightRef.current = false
    }
  }

  const startRunRef = useRef<() => void>(() => {})

  startRunRef.current = () => {
    const now = Date.now()
    if (runInFlightRef.current || isLoadingRef.current || now - lastRunAtRef.current < 300) {
      return
    }
    lastRunAtRef.current = now

    const productIdeaValue = readProductIdea()
    if (!productIdeaValue) {
      const message = 'Please enter a product idea before running the analysis.'
      setValidationError(message)
      setError(message)
      scrollProductIdeaIntoView()
      scrollResultsIntoView()
      return
    }

    runInFlightRef.current = true
    isLoadingRef.current = true
    setIsLoading(true)
    setResult(null)
    setError(null)
    setValidationError(null)
    scrollResultsIntoView()

    pendo.track('analysis_submitted', {
      audience_mode: audienceModeRef.current,
      has_context: Object.values(contextFieldsRef.current).some((v) => v.trim() !== ''),
    })

    void executeAnalysis(productIdeaValue)
  }

  const handleTryExample = () => {
    if (runInFlightRef.current || isLoadingRef.current) return
    // Defensive: never replace text the visitor has typed.
    const hasDraft =
      (productIdeaRef.current?.value.trim() ?? '') !== '' ||
      Object.values(contextFieldsRef.current).some((v) => v.trim() !== '')
    if (hasDraft) return
    const sample = EXAMPLES[audienceModeRef.current]
    if (productIdeaRef.current) {
      productIdeaRef.current.value = sample.productIdea
    }
    setHasIdeaText(true)
    // Update the ref as well as state so the run below picks up the example context immediately.
    contextFieldsRef.current = sample.context
    setContextFields(sample.context)
    setValidationError(null)
    pendo.track('example_run_clicked', { audience_mode: audienceModeRef.current })
    startRunRef.current()
  }

  // Allow links such as /?mode=enterprise (e.g. from the ProductOps newsletter) to preselect a mode.
  useEffect(() => {
    const mode = new URLSearchParams(window.location.search).get('mode')
    if (mode === 'enterprise' || mode === 'startup') {
      setAudienceMode(mode)
    }
  }, [])

  useEffect(() => {
    const button = document.getElementById('run-blind-spot')
    if (!button) return

    const activate = (event: Event) => {
      event.preventDefault()
      event.stopPropagation()
      startRunRef.current()
    }

    button.addEventListener('click', activate)
    button.addEventListener('touchend', activate)

    return () => {
      button.removeEventListener('click', activate)
      button.removeEventListener('touchend', activate)
    }
  }, [])

  useEffect(() => {
    const wasLoading = prevIsLoadingRef.current
    prevIsLoadingRef.current = isLoading
    if (!wasLoading || isLoading) return
    if (error) return
    if (!result) return

    if (isProductAnalysisComplete(result)) {
      pendo.track('analysis_completed', {
        audience_mode: audienceMode,
        persona_count: (result.excluded_personas ?? []).length,
        challenge_count: (result.stakeholder_challenges ?? []).length,
      })
    } else {
      pendo.track('analysis_incomplete', {
        audience_mode: audienceMode,
        persona_count: (result.excluded_personas ?? []).length,
        challenge_count: (result.stakeholder_challenges ?? []).length,
      })
    }
  }, [isLoading, error, result, audienceMode])

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault()
      startRunRef.current()
    }
  }

  return (
    <div className="space-y-6">
      <AudienceModeSelector value={audienceMode} onChange={setAudienceMode} />

      <div className="space-y-6">
        <div className="space-y-3">
          <label htmlFor="product-idea" className="text-sm font-medium text-foreground">
            Describe your product idea
          </label>
          <p className="text-sm text-muted-foreground leading-relaxed">
            You&apos;ll get: the users you&apos;re not designing for, the stakeholders likely to
            push back, and suggested ways to reduce each risk.
          </p>
          {/* Hidden with `invisible` rather than unmounted, so the idea box doesn't jump as the visitor types. */}
          <div
            className={cn(
              'flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground',
              !showTryExample && 'invisible'
            )}
          >
            <button
              type="button"
              onClick={handleTryExample}
              className="min-h-11 touch-manipulation rounded-lg border !border-brand-accent bg-brand-accent/10 px-4 py-2 font-medium text-foreground transition-colors hover:bg-brand-accent/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              See it work on an example
            </button>
            <span>({example.label})</span>
          </div>
          <Textarea
            ref={productIdeaRef}
            id="product-idea"
            name="product-idea"
            placeholder={`e.g. ${example.productIdea}`}
            defaultValue=""
            onKeyDown={handleKeyDown}
            onInput={(e) => {
              setValidationError(null)
              setHasIdeaText(e.currentTarget.value.trim() !== '')
            }}
            autoComplete="off"
            autoCorrect="off"
            spellCheck
            enterKeyHint="enter"
            aria-invalid={!!validationError}
            aria-describedby={validationError ? 'product-idea-error' : undefined}
            className={cn(
              'min-h-[120px] [field-sizing:content] bg-input/80 resize-y focus-visible:ring-ring/50 focus-visible:border-ring',
              validationError && 'border-destructive/60 focus-visible:border-destructive focus-visible:ring-destructive/30'
            )}
          />
          {validationError && (
            <p id="product-idea-error" className="text-sm text-destructive" role="alert">
              {validationError}
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            <span className="hidden sm:inline">
              Tip: press{' '}
              <kbd className="px-1.5 py-0.5 rounded bg-muted text-muted-foreground text-xs">⌘ Enter</kbd>{' '}
              to run the analysis
            </span>
            <span className="sm:hidden">Enter your idea, then tap Run Blind Spot below.</span>
          </p>
        </div>

        <details className="group">
          <summary className="flex min-h-12 cursor-pointer list-none items-center gap-1.5 touch-manipulation text-sm text-muted-foreground hover:text-foreground transition-colors duration-150 [&::-webkit-details-marker]:hidden">
            <span className="inline-block transition-transform duration-200 group-open:rotate-90">
              ›
            </span>
            <span className="group-open:hidden">Add context</span>
            <span className="hidden group-open:inline">Hide context</span>{' '}
            <span className="text-muted-foreground/80 text-xs">(optional — improves accuracy)</span>
          </summary>

          <div className="mt-3 space-y-4">
            <div className="space-y-2">
              <label htmlFor="context-target-market" className="text-sm font-medium text-foreground">
                Target market / users
              </label>
              <Input
                id="context-target-market"
                placeholder={`e.g. ${example.context.targetMarket}`}
                value={contextFields.targetMarket}
                onChange={(e) => updateContextField('targetMarket', e.target.value)}
                className={cn('h-10', contextFieldClassName)}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="context-stage" className="text-sm font-medium text-foreground">
                Stage of development
              </label>
              <Input
                id="context-stage"
                placeholder={`e.g. ${example.context.stageOfDevelopment}`}
                value={contextFields.stageOfDevelopment}
                onChange={(e) => updateContextField('stageOfDevelopment', e.target.value)}
                className={cn('h-10', contextFieldClassName)}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="context-team" className="text-sm font-medium text-foreground">
                Team constraints
              </label>
              <Textarea
                id="context-team"
                placeholder={`e.g. ${example.context.teamConstraints}`}
                value={contextFields.teamConstraints}
                onChange={(e) => updateContextField('teamConstraints', e.target.value)}
                className={cn('min-h-[72px] resize-none', contextFieldClassName)}
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="context-validated" className="text-sm font-medium text-foreground">
                What&apos;s already been validated
              </label>
              <Textarea
                id="context-validated"
                placeholder={`e.g. ${example.context.validated}`}
                value={contextFields.validated}
                onChange={(e) => updateContextField('validated', e.target.value)}
                className={cn('min-h-[72px] resize-none', contextFieldClassName)}
              />
            </div>

            <p className="text-xs text-muted-foreground">
              The more context you provide, the more specific and actionable the analysis will be.
            </p>
          </div>
        </details>

        {/* Never use disabled= — it blocks touch events on many Android browsers */}
        <button
          id="run-blind-spot"
          type="button"
          aria-busy={isLoading}
          className={cn(
            'relative z-10 w-full min-h-14 touch-manipulation rounded-lg px-4 py-3 text-base font-medium transition-colors',
            'bg-brand-accent text-brand-accent-foreground hover:bg-brand-accent/90 active:bg-brand-accent/80',
            isLoading && 'opacity-70',
            'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-offset-2 focus-visible:ring-offset-background'
          )}
        >
          {isLoading ? (
            <span className="flex items-center justify-center gap-2">
              <span className="inline-block w-2 h-2 rounded-full bg-white/60 animate-pulse" />
              {loadingMessage || 'Starting analysis…'}
            </span>
          ) : (
            'Run Blind Spot'
          )}
        </button>
      </div>

      <p
        role="note"
        className="rounded-lg border border-muted-foreground/45 bg-muted/40 px-4 py-3 text-center text-sm font-bold leading-relaxed text-muted-foreground"
      >
        This is a live demo — no account needed. Nothing is kept after you leave this page
        — results can be exported once the analysis completes.
        <span className="mt-1 block font-normal">
          Results are AI-generated and can be wrong or incomplete. Use them as a prompt for
          thinking, not as legal, financial or compliance advice.
        </span>
      </p>

      <ResultsPanel
        result={result}
        isLoading={isLoading}
        error={error}
        onRetry={handleRetry}
      />
    </div>
  )
}
