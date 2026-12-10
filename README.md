# 🎮 Puppet Mon

Who wants to watch someone play a game and have absolutely zero say in what happens? That's just a video. **Puppet Mon** is being built to make game streams interactive: viewers can suggest or trigger curated events that change the run, while the host stays in control of the stream.

We're starting with Game Boy and Game Boy Color, using SameBoy in the browser. That's our first level, not the finish line: the long-term idea is to support other emulators and systems too.

This project is an early scaffold, so the features below are goals—not promises that everything already works. Build it with us, one weird viewer interaction at a time. ✨

## 🕹️ The idea

Imagine watching a Pokémon run and being able to add 100 Full Restores to the enemy's inventory, spawn Zubats, or—if the host allows it—briefly take control of the streamer's game. The fun comes from turning a passive audience into part of the playthrough.

Game-specific ideas belong in text proposals under `roms/[emulator]/`. The eventual effect system will allow only reviewed, registered actions—not arbitrary commands from viewers.

## 🧰 Planned tech stack

- **Web client:** React, TypeScript, and Vite
- **Emulation:** SameBoy's C core compiled to WebAssembly with Emscripten
- **Room server:** Node.js, TypeScript, Fastify, and WebSockets
- **Room state and cooldowns:** Redis
- **Live video and audio:** WebRTC, with WebSockets for signaling
- **Effect packs:** YAML manifests validated with Zod, applied at safe emulator frame boundaries
- **Local game data:** Browser storage such as IndexedDB for saves; ROM files stay on the user's device
- **Development and delivery:** npm workspaces, Docker Compose, automated tests, and GitHub Actions

## 🧠 What you'll learn

- How to organize a TypeScript monorepo with npm workspaces
- How to connect a C emulator to a browser through WebAssembly
- How browser input, rendering, local files, and persistent saves work together
- How to build real-time rooms with WebSockets, Redis, and WebRTC
- How to validate community-authored game effects and keep viewer actions constrained
- How to test, containerize, and ship a multi-package web project

## 🗂️ Repository map

- `apps/web` - browser client
- `apps/server` - room and signaling server
- `packages/sameboy-wasm` - SameBoy WebAssembly integration
- `packages/effects` - validated game effect packs
- `roms/sameboy` - text-only, game-specific effect proposals

## 🚀 Getting started

Use Node.js 22.12 or newer, then install workspace dependencies from the repository root:

```sh
npm install
```

The app and server are still being built, so their run commands will be added as those workspaces become runnable.
