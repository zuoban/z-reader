# Frontend

This project uses Vite, React Router, React, Mantine, and Tailwind CSS. Route components
live in `src/app/` and are wired in `src/main.tsx`. Keep route imports lazy and use
same-origin `/api/*` requests. Vite proxies these requests in development. Go serves
`dist/` and the API in production. Run `make check-frontend` from the repository root
for lint, unit tests, and the production build.
