'use client'

/** Google Form used for post-run feedback (previously only sent to testers by hand). */
const FEEDBACK_SURVEY_URL = 'https://forms.gle/bNL22fzjA2UjqzM26'

/** Shown once a complete analysis is on screen, while the output is still fresh. */
export function FeedbackPrompt() {
  return (
    <div className="rounded-xl border border-border bg-card p-5 text-center animate-card-in">
      <p className="text-sm font-medium text-foreground mb-1">Was this useful?</p>
      <p className="text-sm text-muted-foreground leading-relaxed max-w-md mx-auto mb-4">
        A few short questions about what you got and what would bring you back. It takes about
        two minutes and directly shapes what gets built next.
      </p>
      <a
        href={FEEDBACK_SURVEY_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => pendo.track('feedback_survey_clicked', { location: 'results' })}
        className="inline-flex min-h-11 items-center justify-center rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground hover:bg-muted transition-colors touch-manipulation"
      >
        Give feedback
      </a>
    </div>
  )
}
