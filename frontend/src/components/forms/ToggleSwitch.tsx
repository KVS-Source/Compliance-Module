/**
 * A labelled on/off switch for a single record.
 *
 * `role="switch"` with `aria-checked` rather than a styled checkbox, so a
 * screen reader announces the state and the pending state can disable the
 * control while a request is in flight. `busy` keeps the switch mounted while
 * saving instead of swapping in a spinner, so the row does not reflow and the
 * keyboard focus stays where the user left it.
 */
export function ToggleSwitch({
  checked,
  onChange,
  label,
  busy = false,
  disabled = false,
  onLabel = "On",
  offLabel = "Off",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  /** Announced to assistive technology; the visible text is the state label. */
  label: string;
  busy?: boolean;
  disabled?: boolean;
  onLabel?: string;
  offLabel?: string;
}) {
  return (
    <span className="toggle-switch-wrap">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        aria-busy={busy || undefined}
        className={`toggle-switch${checked ? " is-on" : ""}${busy ? " is-busy" : ""}`}
        disabled={disabled || busy}
        onClick={() => onChange(!checked)}
      >
        <span className="toggle-switch-track" aria-hidden="true">
          <span className="toggle-switch-thumb" />
        </span>
      </button>
      <span
        className={`toggle-switch-state${checked ? " is-on" : ""}`}
        aria-hidden="true"
      >
        {busy ? "Saving…" : checked ? onLabel : offLabel}
      </span>
    </span>
  );
}
