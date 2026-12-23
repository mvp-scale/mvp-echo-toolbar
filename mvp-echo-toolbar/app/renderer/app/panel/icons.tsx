/** The line's icons. The microphone is the toolbar icon's own shape (scripts/generate-tray-icons.js), so the two are one. */

const MIC = 'M12 5C10.9 5 10 5.9 10 7V12C10 13.1 10.9 14 12 14C13.1 14 14 13.1 14 12V7C14 5.9 13.1 5 12 5Z'
  + 'M16.5 12C16.5 14.5 14.5 16.5 12 16.5C9.5 16.5 7.5 14.5 7.5 12H6C6 15.1 8.5 17.6 11.5 18V19.5H12.5V18C15.5 17.6 18 15.1 18 12H16.5Z';
const PAUSE = 'M8 7H10.6V17H8ZM13.4 7H16V17H13.4Z';

export type LineIcon = 'recording' | 'paused' | 'processing' | 'done' | 'error';

/** What each says, for a screen reader and the tip: the picture carries it on screen. */
export const ICON_WORDS: Record<LineIcon, string> = {
  recording: 'Recording', paused: 'Paused', processing: 'Working', done: 'Done', error: 'Problem',
};

export const StateIcon = ({ icon }: { icon: LineIcon }) => (
  <svg className="state" viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
    <rect width="24" height="24" rx="6" fill="var(--tone)" />
    <path d={icon === 'paused' ? PAUSE : MIC} fill="#fff" />
  </svg>
);

export const StopIcon = () => <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect width="10" height="10" rx="1.5" fill="currentColor" /></svg>;
export const CloseIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 3.2l9.6 9.6M12.8 3.2l-9.6 9.6" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>
);
export const IntoIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 8h8M7 4.5L10.5 8 7 11.5M13.5 3v10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" /></svg>
);
