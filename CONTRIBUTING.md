# Contributing to capi-dedup-gateway

Thank you for your interest in contributing!

## Development Setup

1. Fork and clone the repository.
2. Install dependencies:
   ```bash
   npm install
   ```
3. Run tests and type checks:
   ```bash
   npm test
   npm run typecheck
   npm run build
   ```

## Pull Request Guidelines

- Keep changes focused and modular.
- Add Vitest unit or integration tests for every new behavior or bug fix.
- Ensure `npm test`, `npm run typecheck`, and `npm run build` pass before opening a PR.
- Do not include proprietary credentials, real client identifiers, or production endpoints.
