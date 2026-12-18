/** A file path with its Copy button. */
export default function PathRow({ label, value }: { label: string; value: string }) {
  const copy = () => {
    const api = (window as any).electronAPI;
    if (value) Promise.resolve(api?.copyToClipboard?.(value)).catch(() => {});
  };
  return (
    <>
      <div className="lb">{label}</div>
      <div className="ln" data-path={label}>
        <span className="mono path">{value}</span>
        <button type="button" className="btn" onClick={copy}>Copy</button>
      </div>
    </>
  );
}
