## ENG-3539: the pre-push typecheck now fits in swarm memory (2026-12-22)

The hook typechecked the backend with TypeScript 5.7, which needs about 6.7 GB. Swarm jobs on Atem get 4.5 GB, so every backend push from them was killed.

It now runs TypeScript 7.1.2 with one checker thread (`--singleThreaded`, `GOGC=60`): 56 seconds and 3.5 GB for the same 13,515 files. With the default number of checkers it was killed at 3 GB. TypeScript 7 loads no `@types` package unless told to, so the hook passes `--types '*'`; without it there are 291,039 false errors.

The build and the on-demand GitHub typecheck stay on 5.7. The two versions can disagree: 7 found two `Buffer` type errors that 5.7 accepts.
