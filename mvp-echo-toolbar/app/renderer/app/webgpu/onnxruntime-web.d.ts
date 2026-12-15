// onnxruntime-web is nested under parakeet.js; vite.config.ts aliases the import
// to that copy (vite-ort-assets.ts). Only `env` is used here.
declare module 'onnxruntime-web' {
  const ort: any;
  export default ort;
}
