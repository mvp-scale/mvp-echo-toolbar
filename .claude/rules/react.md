---
paths:
  - "mvp-echo-toolbar/app/renderer/**"
---

# React/Renderer Rules

**Applies to**: `app/renderer/`

## Component Patterns

- Functional components with hooks only
- Keep components focused and small
- Colocate styles in component or use Tailwind

## Styling

- Use Tailwind CSS classes
- MVP Scale design system colors:
  - Primary: `oklch(0.55 0.25 264)` (electric blue)
  - Background: Dark theme default
- No inline styles unless dynamic

## State Management

- Use React hooks (`useState`, `useEffect`)
- No external state library needed
- IPC state via custom hooks

## IPC Communication

- Handle loading and error states
