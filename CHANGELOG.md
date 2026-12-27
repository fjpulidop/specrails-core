# Changelog

## [7.2.1](https://github.com/fjpulidop/specrails-core/compare/v7.2.0...v7.2.1) (2026-12-26)


### Bug Fixes

* **sessions:** reopen a Codex thread that holds pictures ([f012627](https://github.com/fjpulidop/specrails-core/commit/f0126276febe5459f0953cb479250b8ff062e997))
* **sessions:** reopen a Codex thread that holds pictures ([bf90697](https://github.com/fjpulidop/specrails-core/commit/bf90697620f0152452b2a3779f05941f05b9a0d6))


### Miscellaneous

* promote staging to main ([25c456b](https://github.com/fjpulidop/specrails-core/commit/25c456b9ec687d4e3d80d0d68d150653a95b8009))

## [7.2.0](https://github.com/fjpulidop/specrails-core/compare/v7.1.0...v7.2.0) (2026-12-26)


### Features

* **sessions:** give Claude's text while it is written ([f3b8cd2](https://github.com/fjpulidop/specrails-core/commit/f3b8cd2489d29d056a21ade0feb5dbffa9089ce7))
* **sessions:** give Claude's text while it is written, keep an early stop, and say why a turn failed ([2cec6f7](https://github.com/fjpulidop/specrails-core/commit/2cec6f772c44f111000d3242eace36f0ae36f4d2))
* **sessions:** say why a turn failed, and never as the agent's own words ([4389b44](https://github.com/fjpulidop/specrails-core/commit/4389b44da82aa06bb784e0d1ee4845cd43d13f0b))


### Bug Fixes

* **redaction:** end a value where its quotes or its code span end ([f71276c](https://github.com/fjpulidop/specrails-core/commit/f71276ca17cef1e19e4845f710b72fae67e04052))
* **redaction:** let a text go on after it names a private key ([52a8863](https://github.com/fjpulidop/specrails-core/commit/52a8863ef8785967bb96cfb66fd88b65aee117be))
* **redaction:** redact what Markdown and cut texts hid ([675fa6e](https://github.com/fjpulidop/specrails-core/commit/675fa6e14d59d9fda73c175e60086f6301e2bcc7))
* **redaction:** take only the port of a host for a port ([0fd2b21](https://github.com/fjpulidop/specrails-core/commit/0fd2b21d9923c16d98ce7a5777d55e59a78e33d9))
* **sessions:** ask for whole messages where one came changed ([f842b5f](https://github.com/fjpulidop/specrails-core/commit/f842b5f1bb60b6bce5081939e769f6c9e11a7ff4))
* **sessions:** do not go on in a Codex thread that never had a turn ([d914ec2](https://github.com/fjpulidop/specrails-core/commit/d914ec2a2e39d3c34f5f5dc245b239c2350b32b3))
* **sessions:** hand a sub-agent the parent's recent turns, however long ([e15c8a3](https://github.com/fjpulidop/specrails-core/commit/e15c8a300f4d269baac942e247e70a4644f1b464))
* **sessions:** keep a stop asked for before the turn has begun ([00bfd1a](https://github.com/fjpulidop/specrails-core/commit/00bfd1a2e2df913f2cfd43fb6d2caffbe1e59048))
* **sessions:** keep the texts of a sub-agent apart ([fd24ec1](https://github.com/fjpulidop/specrails-core/commit/fd24ec13910e56d7866d6f4a02f5d551857de442))
* **sessions:** leave old sub-agents behind when a turn starts ([7c9c087](https://github.com/fjpulidop/specrails-core/commit/7c9c087dbfd5aa61c6fcea37851b2f67b5c75d01))
* **sessions:** leave out the texts of nothing but blanks ([1149b64](https://github.com/fjpulidop/specrails-core/commit/1149b64b66d9350ac896ee110234d49a3c6d7524))
* **sessions:** redact the open end of a text only where it was cut ([2bbf5dd](https://github.com/fjpulidop/specrails-core/commit/2bbf5dda48262efac0299f069c0051f37033a011))
* **sessions:** show the last word of a text that nobody closes ([7eece78](https://github.com/fjpulidop/specrails-core/commit/7eece7832278eb6075e03198ce997537e3436d11))
* **sessions:** start again on Windows without administrator rights ([800a4e9](https://github.com/fjpulidop/specrails-core/commit/800a4e94efb985108808523f33400621d070ee6d))


### Miscellaneous

* promote staging to main ([30daf4d](https://github.com/fjpulidop/specrails-core/commit/30daf4d67e099b1b0c1c323423063cc1f11390bb))

## [7.1.0](https://github.com/fjpulidop/specrails-core/compare/v7.0.0...v7.1.0) (2026-12-22)


### Features

* **models:** move Opus and Sonnet to Claude 5.6 ([0985e68](https://github.com/fjpulidop/specrails-core/commit/0985e68779d950a8fe97af153c9b5ce10e009387))
* **models:** move Opus and Sonnet to Claude 5.6 and Fable to 5.2 ([a05ef11](https://github.com/fjpulidop/specrails-core/commit/a05ef11fdbb9f9acb4ebb237bfcd4febf51274ad))


### Bug Fixes

* **models:** run Fable 5.2 for the fable alias ([f3b3b03](https://github.com/fjpulidop/specrails-core/commit/f3b3b0380a1226bb398c50f63211ca9b4255e561))


### Miscellaneous

* promote staging to main ([30e8ca9](https://github.com/fjpulidop/specrails-core/commit/30e8ca9f9ad2d31f9d61e5e39cf4dcacbbe425ba))

## [7.0.0](https://github.com/fjpulidop/specrails-core/compare/v6.15.0...v7.0.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* the engine, the installer (`init`, `install-framework`, `swap-current`, `assemble`, `pipeline`), the old runtime operations and the `./agent-runtime/engine` and `./schemas/*` exports are removed.

### Features

* Core is sessions, host verification, slots and rules inventory ([5b80788](https://github.com/fjpulidop/specrails-core/commit/5b807889b8532c0da4d544cfc0ba7c416731fcf5))
* **derive:** a complete change manifest and the session's decisions, checked by the host ([5ce84e1](https://github.com/fjpulidop/specrails-core/commit/5ce84e1e6665268441d82055a84829c1f91f859a))
* **derive:** adopt a change that was derived before, reading only what moved ([864c7f8](https://github.com/fjpulidop/specrails-core/commit/864c7f8803c0c7db1ba5e627c4518c2ab9a8b1f6))
* **derive:** adopt a change the session kept current itself ([7f6867a](https://github.com/fjpulidop/specrails-core/commit/7f6867a1956c9df289c55ea6d1e97595b3cb9cdd))
* **derive:** keep the decision ids the host assigns ([5179dd9](https://github.com/fjpulidop/specrails-core/commit/5179dd99db2efaaa02b44a85403c98b63dc89059))
* Desktop level for automatic Core updates; an unreachable provider is a typed outage (contract 5.25) ([e3f28b8](https://github.com/fjpulidop/specrails-core/commit/e3f28b8db5e04bd532f465a664eea61b73937b5b))
* **release:** declare the lowest Desktop level a Core works with ([3def91d](https://github.com/fjpulidop/specrails-core/commit/3def91d991c2649a89bd646d5488d6b5d71b9648))
* **sessions:** a provider that cannot be reached is a typed outage (contract 5.25) ([6b37d20](https://github.com/fjpulidop/specrails-core/commit/6b37d20b448b360f351d7b4417a2b7cf2b1e2a3a))
* **sessions:** consumption by agent, in one token meaning for every provider (contract 5.26) ([6dd681e](https://github.com/fjpulidop/specrails-core/commit/6dd681efe0e78c1ca0be562d22dbce4ab4a0175d))
* **sessions:** consumption by agent, in one token meaning for every provider (contract 5.26) ([e6ba229](https://github.com/fjpulidop/specrails-core/commit/e6ba2299cbf705c0d87398c4ccef469ba63b3eae))
* **sessions:** fresh provider session on request, with a seed (contract 5.24) ([ee7226f](https://github.com/fjpulidop/specrails-core/commit/ee7226f1edd15f690faefd6f5bf6f190fac706de))
* **sessions:** fresh provider session on request, with a seed (contract 5.24) ([9d9fc79](https://github.com/fjpulidop/specrails-core/commit/9d9fc7993bacf6d2a9e8e6788306cfc3181e935c))
* **verification:** a host names the paths of a checkout that are not the work ([dcdc611](https://github.com/fjpulidop/specrails-core/commit/dcdc611ed72073b51d287066d48156ae10181b4f))
* **verification:** runtime verify, host verification for another process ([ce8dacd](https://github.com/fjpulidop/specrails-core/commit/ce8dacdf8bd36c3f84c0399e692903180dd3b447))
* **verification:** verify --identify names the content without running ([bcc785a](https://github.com/fjpulidop/specrails-core/commit/bcc785a960612a9a562c1f5f016d66a1f45cc2ef))
* **verification:** verify on the host as a plain function ([b1bc886](https://github.com/fjpulidop/specrails-core/commit/b1bc886e5c90b667736d364facbf94383c00b968))


### Bug Fixes

* **roles:** charge a resumed turn its own cost, not the session's total ([d0125f0](https://github.com/fjpulidop/specrails-core/commit/d0125f001e4dc3a149b7670ec2fb139154009605))
* **runtime:** a turn that opens large files no longer ends with output_limit ([67f3add](https://github.com/fjpulidop/specrails-core/commit/67f3add4114f9fa3192c98b8d7b29edd6b6df063))
* **sessions:** a Claude turn reports the main agent's model ([32bf709](https://github.com/fjpulidop/specrails-core/commit/32bf709c872128e7ad4187ba180725607c7613ff))
* **trace:** a stale tag counts against a change only when the change wrote it ([1204e70](https://github.com/fjpulidop/specrails-core/commit/1204e70049c027b6e5be708f8f1d0b8921a7ef33))
* **trace:** find tagged tests in languages no file-name shape covers ([350b0b9](https://github.com/fjpulidop/specrails-core/commit/350b0b92e223d1158f3d619e81c5350e5f44d2e6))
* **verification:** one command can prove several criteria ([b112f48](https://github.com/fjpulidop/specrails-core/commit/b112f48ca9a8e4ac2deb4078fa8740a695a9e7ea))
* **verify:** run a proposed script with the interpreter it names ([217af94](https://github.com/fjpulidop/specrails-core/commit/217af948fe4dad53f8bbcf49416aa78e6d3e4e9d))


### Documentation

* **engine:** the change manifest, decision coverage and test discovery by tag ([e3a101b](https://github.com/fjpulidop/specrails-core/commit/e3a101be3b3e6a32ebdf5f03838f9cc81277f438))
* **sessions:** fresh provider sessions in the architecture, journal, driver and Desktop guides ([b5345cf](https://github.com/fjpulidop/specrails-core/commit/b5345cf7cef536175c8fe171a026bfbdfcba01f9))


### Miscellaneous

* **contract:** schema 5.27 for the derive `adopt` param ([db4eafb](https://github.com/fjpulidop/specrails-core/commit/db4eafbf4b43a2e48ba8736426b157321712295d))
* promote staging to main ([e04568f](https://github.com/fjpulidop/specrails-core/commit/e04568fadf67868ebd4c8e57ebce7ee4ab129a71))

## [6.15.0](https://github.com/fjpulidop/specrails-core/compare/v6.14.0...v6.15.0) (2026-12-12)


### Features

* **agent-runtime:** machine-wide execution slots ([973a26f](https://github.com/fjpulidop/specrails-core/commit/973a26fa8491564513c5b1b6789ad570f3a743f4))
* **cli:** slot run, status and release ([823f3d5](https://github.com/fjpulidop/specrails-core/commit/823f3d53e6b5c25a6ade80ab53ce80637a423d38))
* **contract:** execution slots capability (contract 5.23) ([c7be264](https://github.com/fjpulidop/specrails-core/commit/c7be2642dd051a1d23f3613619b317fb377756f0))
* **sessions:** never strand deferred updates, graceful background limits, bounded session size, execution slots ([4c953a2](https://github.com/fjpulidop/specrails-core/commit/4c953a2de5cb1bbaafb561b720a45fa54467e663))
* **sessions:** never strand deferred updates; graceful background limits ([861ec89](https://github.com/fjpulidop/specrails-core/commit/861ec89a741b628d4d1188ce2fc3f119c3131937))


### Documentation

* **sessions:** configuration updates and background limits ([a741ecd](https://github.com/fjpulidop/specrails-core/commit/a741ecd1dc09bd4680a508b931f97dd6110e54ba))


### Miscellaneous

* promote staging to main ([41521b6](https://github.com/fjpulidop/specrails-core/commit/41521b6ed2a4d30d020fcf5eaff88b0016035173))

## [6.14.0](https://github.com/fjpulidop/specrails-core/compare/v6.13.1...v6.14.0) (2026-12-10)


### Features

* **agent-runtime:** continue interrupted write turns, cached-only baseline ([b48fc2b](https://github.com/fjpulidop/specrails-core/commit/b48fc2b2f4292c8b4c628a95c52138298ef85ac9))
* **agent-runtime:** continue interrupted write turns, cached-only baseline ([bc75bc7](https://github.com/fjpulidop/specrails-core/commit/bc75bc7388eb1c5a746678fccac92ac0fbcbd228))
* **agent-runtime:** effort preference, hermetic verification, plan dedupe ([7c80395](https://github.com/fjpulidop/specrails-core/commit/7c80395f3d274c353b71f5b6cdc6f1fe254b61eb))
* **agent-runtime:** effort preference, hermetic verification, plan dedupe ([7eca7e1](https://github.com/fjpulidop/specrails-core/commit/7eca7e101ea9c3dbfbfb4f968b542ddf2fc6a391))
* **agent-runtime:** loops phase 1 — flaky confirmation, baseline cache, receipt carry, typed stops, requirement trace ([85cb50f](https://github.com/fjpulidop/specrails-core/commit/85cb50fd8a1f65f12d180207af9cb4282af409b0))
* **agent-runtime:** loops phase 1 (verify, receipt carry, limits, stops, trace) ([d8d4bcd](https://github.com/fjpulidop/specrails-core/commit/d8d4bcdc193a5592ce83182d49694d41ba5dfedf))


### Bug Fixes

* **agent-runtime:** read Windows short paths in test output; pin line endings in the cache tests ([4c1f7aa](https://github.com/fjpulidop/specrails-core/commit/4c1f7aa8c79432898542b673c0ce72f24ec3c198))


### Miscellaneous

* promote staging to main ([a1ff67c](https://github.com/fjpulidop/specrails-core/commit/a1ff67c50348cda1d02b4f6d2dc49cfb262d2518))

## [6.13.1](https://github.com/fjpulidop/specrails-core/compare/v6.13.0...v6.13.1) (2026-12-06)


### Documentation

* README says Core runs only inside Desktop, and covers what changed since 6.12 ([37e0f89](https://github.com/fjpulidop/specrails-core/commit/37e0f89972a270eaa6a6f2276274cc21999adaee))


### Miscellaneous

* promote staging to main ([bf46579](https://github.com/fjpulidop/specrails-core/commit/bf46579b9b8b613c6bfe13ae9c991229410a871e))

## [6.13.0](https://github.com/fjpulidop/specrails-core/compare/v6.12.3...v6.13.0) (2026-12-03)


### Features

* **codex:** report plan updates as update_plan tool calls ([#492](https://github.com/fjpulidop/specrails-core/issues/492)) ([e3e45f1](https://github.com/fjpulidop/specrails-core/commit/e3e45f1b21981c685dc5becc40132f6f85bcce0a))


### Bug Fixes

* **pipeline:** report a stopped command's reason deterministically ([0d4eb7e](https://github.com/fjpulidop/specrails-core/commit/0d4eb7e824efad5ff4384e93da7416771f0ee21c))

## [6.12.3](https://github.com/fjpulidop/specrails-core/compare/v6.12.2...v6.12.3) (2026-11-29)


### Bug Fixes

* **flow-spec:** Intent → Spec reliability and speed from the overnight benchmark ([#489](https://github.com/fjpulidop/specrails-core/issues/489)) ([b48305a](https://github.com/fjpulidop/specrails-core/commit/b48305aa8d26817b40817b25927c442b72813153))

## [6.12.2](https://github.com/fjpulidop/specrails-core/compare/v6.12.1...v6.12.2) (2026-11-24)


### Bug Fixes

* **verify:** rebuild native addons for the verifying Node and give agents its PATH ([#487](https://github.com/fjpulidop/specrails-core/issues/487)) ([0c40491](https://github.com/fjpulidop/specrails-core/commit/0c404917116c0d37d085634fe58a952b8b6da226))

## [6.12.1](https://github.com/fjpulidop/specrails-core/compare/v6.12.0...v6.12.1) (2026-11-22)


### Bug Fixes

* **engine:** verify a dead executor's lease reliably on Windows ([#482](https://github.com/fjpulidop/specrails-core/issues/482)) ([f178f34](https://github.com/fjpulidop/specrails-core/commit/f178f34918d6c7d9e083f276ae1c0112dc46199e))

## [6.12.0](https://github.com/fjpulidop/specrails-core/compare/v6.11.1...v6.12.0) (2026-11-22)


### Features

* **sessions:** report context usage per turn; docs refresh ([#481](https://github.com/fjpulidop/specrails-core/issues/481)) ([e1a9fe2](https://github.com/fjpulidop/specrails-core/commit/e1a9fe2cf53295b48761a2727a5f9dd1c9ca9098))

## [6.11.1](https://github.com/fjpulidop/specrails-core/compare/v6.11.0...v6.11.1) (2026-11-17)


### Bug Fixes

* **runtime:** run CLI agents with no total time limit unless one is set ([#479](https://github.com/fjpulidop/specrails-core/issues/479)) ([83c537a](https://github.com/fjpulidop/specrails-core/commit/83c537a41806a54bd377a3beb89a92e659596ef5))

## [6.11.0](https://github.com/fjpulidop/specrails-core/compare/v6.10.0...v6.11.0) (2026-11-16)


### Features

* **runtime:** run roles without a turn limit when maxTurns is unset ([#477](https://github.com/fjpulidop/specrails-core/issues/477)) ([2192c8d](https://github.com/fjpulidop/specrails-core/commit/2192c8d267c00f4e1d6fd9d6c81bbef4e13931db))

## [6.10.0](https://github.com/fjpulidop/specrails-core/compare/v6.9.1...v6.10.0) (2026-11-15)


### Features

* **sessions:** report Codex generated images as turn.image ([#474](https://github.com/fjpulidop/specrails-core/issues/474)) ([31bd6d0](https://github.com/fjpulidop/specrails-core/commit/31bd6d01df23d54a4247588925edd21d61ba5f0e))


### Bug Fixes

* **engine:** allow Windows regex watchdog scheduling headroom ([#475](https://github.com/fjpulidop/specrails-core/issues/475)) ([b6f680a](https://github.com/fjpulidop/specrails-core/commit/b6f680a54e6b76b9deddd823ddd10f5f7512be86))

## [6.9.1](https://github.com/fjpulidop/specrails-core/compare/v6.9.0...v6.9.1) (2026-11-15)


### Bug Fixes

* **runtime:** put archive preflight guidance before OpenSpec output ([#472](https://github.com/fjpulidop/specrails-core/issues/472)) ([7adae7b](https://github.com/fjpulidop/specrails-core/commit/7adae7bbb687775731318cc54826b39703813852))

## [6.9.0](https://github.com/fjpulidop/specrails-core/compare/v6.8.0...v6.9.0) (2026-11-14)


### Features

* **runtime:** smarter runs (environment facts, fail reasons, frozen-artifact tasks) ([#470](https://github.com/fjpulidop/specrails-core/issues/470)) ([ef80372](https://github.com/fjpulidop/specrails-core/commit/ef8037293e9235204e8d9e0fb74371f634ccea75))


### Bug Fixes

* **runtime:** steer the planner off legacy main specs in the archive preflight ([#466](https://github.com/fjpulidop/specrails-core/issues/466)) ([0fc0fab](https://github.com/fjpulidop/specrails-core/commit/0fc0fab74535fd23f1e5a8b0addd861470669010))

## [6.8.0](https://github.com/fjpulidop/specrails-core/compare/v6.7.5...v6.8.0) (2026-11-12)


### Features

* **engine:** host-task machine interrupts for host-owned effects ([#463](https://github.com/fjpulidop/specrails-core/issues/463)) ([b8b9837](https://github.com/fjpulidop/specrails-core/commit/b8b983795575d896d2ce5389e8ab0d86aff034f4))
* **engine:** machine-wide verification turns so concurrent runs share the CPU ([#464](https://github.com/fjpulidop/specrails-core/issues/464)) ([a3d893c](https://github.com/fjpulidop/specrails-core/commit/a3d893ccbc362357fcc5252795e511848a5776c7))

## [6.7.5](https://github.com/fjpulidop/specrails-core/compare/v6.7.4...v6.7.5) (2026-11-09)


### Bug Fixes

* **engine:** give question answers to later turns through the history ([#459](https://github.com/fjpulidop/specrails-core/issues/459)) ([2e63198](https://github.com/fjpulidop/specrails-core/commit/2e6319801fa8ffdef5e521f92fd572def2751b7b))

## [6.7.4](https://github.com/fjpulidop/specrails-core/compare/v6.7.3...v6.7.4) (2026-11-08)


### Bug Fixes

* **openspec:** name the scoped tool the way each transport shows it ([#456](https://github.com/fjpulidop/specrails-core/issues/456)) ([3046abc](https://github.com/fjpulidop/specrails-core/commit/3046abc56f758a86eaf763b9b6a91a604d17e671))

## [6.7.3](https://github.com/fjpulidop/specrails-core/compare/v6.7.2...v6.7.3) (2026-11-08)


### Bug Fixes

* **verify:** run project commands with the login-shell PATH ([#454](https://github.com/fjpulidop/specrails-core/issues/454)) ([40e736a](https://github.com/fjpulidop/specrails-core/commit/40e736a99f8fc6225ebc6e970027efdddbf3d74e))

## [6.7.2](https://github.com/fjpulidop/specrails-core/compare/v6.7.1...v6.7.2) (2026-11-06)


### Bug Fixes

* **verify:** report stop reasons and keep npm test inside the limits ([#450](https://github.com/fjpulidop/specrails-core/issues/450)) ([6eea80b](https://github.com/fjpulidop/specrails-core/commit/6eea80bb3744d1755c1bdab636af635f65540d3f))

## [6.7.1](https://github.com/fjpulidop/specrails-core/compare/v6.7.0...v6.7.1) (2026-11-03)


### Bug Fixes

* Intent wording for the Intent -&gt; Spec reference and pin Fable 5.1 ([#446](https://github.com/fjpulidop/specrails-core/issues/446)) ([d9ef55a](https://github.com/fjpulidop/specrails-core/commit/d9ef55add52af08ab1658a1a15edc9203df90da3))

## [6.7.0](https://github.com/fjpulidop/specrails-core/compare/v6.6.5...v6.7.0) (2026-10-25)


### Features

* **engine:** add derive-change piece and deriver engine role ([a57d851](https://github.com/fjpulidop/specrails-core/commit/a57d8515453ac6f423b2e30783161d003e4d72ed))
* feedback-2026-10 Core runtime (integration of [#435](https://github.com/fjpulidop/specrails-core/issues/435), [#436](https://github.com/fjpulidop/specrails-core/issues/436), [#438](https://github.com/fjpulidop/specrails-core/issues/438), [#440](https://github.com/fjpulidop/specrails-core/issues/440)) ([1f68803](https://github.com/fjpulidop/specrails-core/commit/1f688038f063f1abf15d28a6c8273b37ef940bef))
* **runtime:** add the reviewer's advisory risk brief ([7e706a7](https://github.com/fjpulidop/specrails-core/commit/7e706a74d8634fbd18e359b24d645ff9ed736b4d))
* **runtime:** rules inventory, Claude CLAUDE.md block, bounded Flow→Spec repair loop ([#444](https://github.com/fjpulidop/specrails-core/issues/444)) ([2c05c2b](https://github.com/fjpulidop/specrails-core/commit/2c05c2b6c48835572a9bcdd5e5d5550c799375bf))
* **sessions:** add interrupt delivery for real mid-turn corrections ([7f6999e](https://github.com/fjpulidop/specrails-core/commit/7f6999e7b7b80e57c9d173871820d02be889dadb))


### Bug Fixes

* **sessions:** redact secrets before persisting the session journal ([5729fdc](https://github.com/fjpulidop/specrails-core/commit/5729fdca420b4e807b3937bbd49e66e95271b6e1))


### Documentation

* align security policy, runtime docs and contract text with the code ([#437](https://github.com/fjpulidop/specrails-core/issues/437)) ([a5e25fd](https://github.com/fjpulidop/specrails-core/commit/a5e25fd6ac1292913a5ad06bd699bfa6e323a926))
* **runtime:** state contract 5.5 ([d6083fc](https://github.com/fjpulidop/specrails-core/commit/d6083fc9d6f2e0782135438e3d5d387ddf482493))
* **runtime:** state contract 5.6 and role instructions 16 ([4dd279b](https://github.com/fjpulidop/specrails-core/commit/4dd279ba368ef802939c05aeec0b9b9d8c812b2a))


### Miscellaneous

* **contract:** bump schemaVersion to 5.4 for the interrupt delivery ([50b05e6](https://github.com/fjpulidop/specrails-core/commit/50b05e6523991387b04f59d4e893334e1be60b84))
* **deps-dev:** bump the compatible-development group across 1 directory with 2 updates ([#429](https://github.com/fjpulidop/specrails-core/issues/429)) ([d2246fd](https://github.com/fjpulidop/specrails-core/commit/d2246fd551e14636f2f27bedcef3e3430e33dd72))
* **deps:** bump actions/download-artifact from 4.3.0 to 8.0.2 ([#420](https://github.com/fjpulidop/specrails-core/issues/420)) ([f73c41f](https://github.com/fjpulidop/specrails-core/commit/f73c41f07e42f94336d388a472210f3f4fe00c8f))
* **deps:** bump actions/setup-node from 6.3.0 to 7.1.0 ([#421](https://github.com/fjpulidop/specrails-core/issues/421)) ([91cd630](https://github.com/fjpulidop/specrails-core/commit/91cd630be15103d7f4af7b46997e7f41e05635e5))
* **deps:** bump actions/upload-artifact ([#419](https://github.com/fjpulidop/specrails-core/issues/419)) ([a4cfab8](https://github.com/fjpulidop/specrails-core/commit/a4cfab8697b5bbfd73f0781b6db4913465092a9c))
* **deps:** bump the compatible-runtime group across 1 directory with 6 updates ([#430](https://github.com/fjpulidop/specrails-core/issues/430)) ([b6ee318](https://github.com/fjpulidop/specrails-core/commit/b6ee3185a6ba20eb9f01062aeba1a78148f73631))

## [6.6.5](https://github.com/fjpulidop/specrails-core/compare/v6.6.4...v6.6.5) (2026-10-20)


### Bug Fixes

* **deps:** upgrade OpenSpec to 1.14.3 ([#433](https://github.com/fjpulidop/specrails-core/issues/433)) ([5ec8b0e](https://github.com/fjpulidop/specrails-core/commit/5ec8b0e11af8208cf59fc444848dfc6a3f2dac56))

## [6.6.4](https://github.com/fjpulidop/specrails-core/compare/v6.6.3...v6.6.4) (2026-10-19)


### Bug Fixes

* **deps:** patch vulnerable transitive dependencies ([#431](https://github.com/fjpulidop/specrails-core/issues/431)) ([c831456](https://github.com/fjpulidop/specrails-core/commit/c831456befce6237e66ecf850c351a3a05b0a9c5))

## [6.6.3](https://github.com/fjpulidop/specrails-core/compare/v6.6.2...v6.6.3) (2026-10-15)


### Bug Fixes

* **runtime:** run host installs asynchronously so the lease stays alive ([#427](https://github.com/fjpulidop/specrails-core/issues/427)) ([9c06c31](https://github.com/fjpulidop/specrails-core/commit/9c06c31de3436b0a0e374c74fd307a70665f8f2f))

## [6.6.2](https://github.com/fjpulidop/specrails-core/compare/v6.6.1...v6.6.2) (2026-10-13)


### Bug Fixes

* **runtime:** catch unarchivable OpenSpec changes at validate ([#425](https://github.com/fjpulidop/specrails-core/issues/425)) ([02e2132](https://github.com/fjpulidop/specrails-core/commit/02e2132b2f3b6a969767d5fa448638778632d898))

## [6.6.1](https://github.com/fjpulidop/specrails-core/compare/v6.6.0...v6.6.1) (2026-10-13)


### Bug Fixes

* **runtime:** say how to raise a role's turn limit ([#423](https://github.com/fjpulidop/specrails-core/issues/423)) ([19b0160](https://github.com/fjpulidop/specrails-core/commit/19b0160569c6cc6f7c1793020de2e5ddce8f8622))

## [6.6.0](https://github.com/fjpulidop/specrails-core/compare/v6.5.0...v6.6.0) (2026-10-11)


### Features

* **runtime:** adopt verification output, repair version drift + Dependabot updates ([#414](https://github.com/fjpulidop/specrails-core/issues/414)) ([544860b](https://github.com/fjpulidop/specrails-core/commit/544860b45cf5db0df68152ab774ef932727fd1f1))

## [6.5.0](https://github.com/fjpulidop/specrails-core/compare/v6.4.0...v6.5.0) (2026-10-08)


### Features

* **sessions:** agent session runtime (Core as the agent engine) ([#412](https://github.com/fjpulidop/specrails-core/issues/412)) ([7970762](https://github.com/fjpulidop/specrails-core/commit/7970762b1b207e8934343d855b9bd597cee564cb))

## [6.4.0](https://github.com/fjpulidop/specrails-core/compare/v6.3.0...v6.4.0) (2026-10-07)


### Features

* **runtime:** host-owned environment repair, setup commands and structured blockers ([#410](https://github.com/fjpulidop/specrails-core/issues/410)) ([053037c](https://github.com/fjpulidop/specrails-core/commit/053037c723e6c07af90c47be2387199fe4774fad))

## [6.3.0](https://github.com/fjpulidop/specrails-core/compare/v6.2.2...v6.3.0) (2026-10-06)


### Features

* senior implement roles with blast-radius discipline; retire installed role templates ([#408](https://github.com/fjpulidop/specrails-core/issues/408)) ([d74696e](https://github.com/fjpulidop/specrails-core/commit/d74696ed94eeb45570c1a682bd5c1913f1da9182))

## [6.2.2](https://github.com/fjpulidop/specrails-core/compare/v6.2.1...v6.2.2) (2026-10-05)


### Bug Fixes

* preserve compiler errors in verification diagnostics ([#402](https://github.com/fjpulidop/specrails-core/issues/402)) ([f8d8cbc](https://github.com/fjpulidop/specrails-core/commit/f8d8cbcc91d975b82a54a21c82c8d42398f0a2a4))

## [6.2.1](https://github.com/fjpulidop/specrails-core/compare/v6.2.0...v6.2.1) (2026-10-03)


### Bug Fixes

* improve OpenSpec participation and verification correction feedback ([#400](https://github.com/fjpulidop/specrails-core/issues/400)) ([cbcc601](https://github.com/fjpulidop/specrails-core/commit/cbcc601fb1add56881b1e53ebf03a4e7f48bf2e9))

## [6.2.0](https://github.com/fjpulidop/specrails-core/compare/v6.1.0...v6.2.0) (2026-09-30)


### Features

* **runtime:** support host-defined implementation workflows and evidence gates ([#398](https://github.com/fjpulidop/specrails-core/issues/398)) ([866f4fe](https://github.com/fjpulidop/specrails-core/commit/866f4fe0049b95b79a5aab498dc7badb5c8df5ce))

## [6.1.0](https://github.com/fjpulidop/specrails-core/compare/v6.0.1...v6.1.0) (2026-09-29)


### Features

* durable LangGraph definition engine (checkpoint) ([#389](https://github.com/fjpulidop/specrails-core/issues/389)) ([bdac2a3](https://github.com/fjpulidop/specrails-core/commit/bdac2a3e1eb261334ec9f7adae5bac15a501cbeb))

## [6.0.1](https://github.com/fjpulidop/specrails-core/compare/v6.0.0...v6.0.1) (2026-09-25)


### Bug Fixes

* **runtime:** keep implementations surgical and stop circular correction loops ([#383](https://github.com/fjpulidop/specrails-core/issues/383)) ([f839baf](https://github.com/fjpulidop/specrails-core/commit/f839baf7ab8a3773d6f5041d73533773f38ca64a))

## [6.0.0](https://github.com/fjpulidop/specrails-core/compare/v5.6.0...v6.0.0) (2026-09-24)


### ⚠ BREAKING CHANGES

* specrails-core now ships only what specrails-desktop drives.

### Code Refactoring

* make Core a thin, Desktop-only engine ([#379](https://github.com/fjpulidop/specrails-core/issues/379)) ([92b3683](https://github.com/fjpulidop/specrails-core/commit/92b3683f77b7fa60803b8e12f168942d876cee4a))

## [5.6.0](https://github.com/fjpulidop/specrails-core/compare/v5.5.1...v5.6.0) (2026-09-24)


### Features

* **claude:** pin Opus alias to Claude Opus 5.5 ([#377](https://github.com/fjpulidop/specrails-core/issues/377)) ([3395627](https://github.com/fjpulidop/specrails-core/commit/339562788a04a7a26050310d69f6a7f2e7742d49))
* **runtime:** add scoped recovery for stopped workflows ([#376](https://github.com/fjpulidop/specrails-core/issues/376)) ([6c8e8bb](https://github.com/fjpulidop/specrails-core/commit/6c8e8bb036e948fd4648a0740b9db8e03b96222e))

## [5.5.1](https://github.com/fjpulidop/specrails-core/compare/v5.5.0...v5.5.1) (2026-09-19)


### Miscellaneous

* **deps:** keep @fission-ai/openspec out of dependabot bumps ([#368](https://github.com/fjpulidop/specrails-core/issues/368)) ([dbaf72f](https://github.com/fjpulidop/specrails-core/commit/dbaf72f6cd74337bc1d4848caa4ba753bfbf215f))

## [5.5.0](https://github.com/fjpulidop/specrails-core/compare/v5.4.0...v5.5.0) (2026-09-18)


### Features

* **runtime:** fixer node, small-model guardrails and role continuity ([#364](https://github.com/fjpulidop/specrails-core/issues/364)) ([600b30d](https://github.com/fjpulidop/specrails-core/commit/600b30dd1a927850cf1571c6abb43f8b84151ab0))

## [5.4.0](https://github.com/fjpulidop/specrails-core/compare/v5.3.0...v5.4.0) (2026-09-12)


### Features

* **runtime:** make programmatic OpenSpec workflows the default ([#358](https://github.com/fjpulidop/specrails-core/issues/358)) ([2427141](https://github.com/fjpulidop/specrails-core/commit/2427141bf61ea38785b3741cd1f66270743a476b))

## [5.3.0](https://github.com/fjpulidop/specrails-core/compare/v5.2.3...v5.3.0) (2026-09-12)


### Features

* **runtime:** programmatic agent runtime on a real LangGraph graph ([#356](https://github.com/fjpulidop/specrails-core/issues/356)) ([35a58f9](https://github.com/fjpulidop/specrails-core/commit/35a58f92918fa1aa7b6524408ee5bed8464776a0))

## [5.2.3](https://github.com/fjpulidop/specrails-core/compare/v5.2.2...v5.2.3) (2026-09-10)


### Bug Fixes

* **runtime:** preserve verification across provider handoffs ([#354](https://github.com/fjpulidop/specrails-core/issues/354)) ([17af7b9](https://github.com/fjpulidop/specrails-core/commit/17af7b9a913a2226324326ca6734e0abb00fc15b))

## [5.2.2](https://github.com/fjpulidop/specrails-core/compare/v5.2.1...v5.2.2) (2026-09-09)


### Bug Fixes

* **runtime:** exclude agent session identity from verification receipts ([#352](https://github.com/fjpulidop/specrails-core/issues/352)) ([cd163db](https://github.com/fjpulidop/specrails-core/commit/cd163dba023148b079b21b064be5a71663d6fc56))

## [5.2.1](https://github.com/fjpulidop/specrails-core/compare/v5.2.0...v5.2.1) (2026-09-09)


### Bug Fixes

* **release:** bind publication to the tagged commit CI ([#350](https://github.com/fjpulidop/specrails-core/issues/350)) ([3e922b8](https://github.com/fjpulidop/specrails-core/commit/3e922b8d907a64539403d723d3bcb20b00b1c7c0))

## [5.2.0](https://github.com/fjpulidop/specrails-core/compare/v5.1.1...v5.2.0) (2026-09-09)


### Features

* **runtime:** require acceptance evidence before completing implement ([#347](https://github.com/fjpulidop/specrails-core/issues/347)) ([2255646](https://github.com/fjpulidop/specrails-core/commit/2255646a4aedcfb6e036b049d78cf2361ee60194))

## [5.1.1](https://github.com/fjpulidop/specrails-core/compare/v5.1.0...v5.1.1) (2026-09-08)


### Bug Fixes

* **installer:** snapshot installs without symlink privilege ([#345](https://github.com/fjpulidop/specrails-core/issues/345)) ([09a2ebd](https://github.com/fjpulidop/specrails-core/commit/09a2ebdbda02a7b077a08ecb3ab4fd1d5cd31da3))

## [5.1.0](https://github.com/fjpulidop/specrails-core/compare/v5.0.0...v5.1.0) (2026-09-07)


### Features

* make provider pipelines and Core updates reliable ([#334](https://github.com/fjpulidop/specrails-core/issues/334)) ([f3abc04](https://github.com/fjpulidop/specrails-core/commit/f3abc043510dc928abee30f54f8496c907149ad1))


### Bug Fixes

* **installer:** quote the command path when running through cmd.exe ([#344](https://github.com/fjpulidop/specrails-core/issues/344)) ([624a5e8](https://github.com/fjpulidop/specrails-core/commit/624a5e8341d81e92d602e81be1faa8d830d7c90c))

## [5.0.0](https://github.com/fjpulidop/specrails-core/compare/v4.12.0...v5.0.0) (2026-07-21)


### ⚠ BREAKING CHANGES

* simplify-core v5 + pipeline cost economy ([#331](https://github.com/fjpulidop/specrails-core/issues/331))

### Features

* simplify-core v5 + pipeline cost economy ([#331](https://github.com/fjpulidop/specrails-core/issues/331)) ([b8d9ca7](https://github.com/fjpulidop/specrails-core/commit/b8d9ca7387db6735c593043abd74ddbb77f9aacd))

## [4.12.0](https://github.com/fjpulidop/specrails-core/compare/v4.11.3...v4.12.0) (2026-07-20)


### Features

* add Kimi Code as a first-class AI provider ([#328](https://github.com/fjpulidop/specrails-core/issues/328)) ([796d2eb](https://github.com/fjpulidop/specrails-core/commit/796d2eb0cd246410c64acd25b14844e48e2902ab))

## [4.11.3](https://github.com/fjpulidop/specrails-core/compare/v4.11.2...v4.11.3) (2026-07-18)


### Bug Fixes

* **batch-implement:** teach the orchestrator its desktop rail execution context ([#326](https://github.com/fjpulidop/specrails-core/issues/326)) ([12836cf](https://github.com/fjpulidop/specrails-core/commit/12836cfe3ab870e3b0d6b1852e9604b7e68bbe47))

## [4.11.2](https://github.com/fjpulidop/specrails-core/compare/v4.11.1...v4.11.2) (2026-07-18)


### Bug Fixes

* **batch-implement:** run wave invocations in the foreground ([#324](https://github.com/fjpulidop/specrails-core/issues/324)) ([165a924](https://github.com/fjpulidop/specrails-core/commit/165a92477102fcdec5f2b4cf01c6d6b2f031d924))

## [4.11.1](https://github.com/fjpulidop/specrails-core/compare/v4.11.0...v4.11.1) (2026-07-05)


### Bug Fixes

* **architect:** calibrate investigation + design effort to the change's blast radius ([#322](https://github.com/fjpulidop/specrails-core/issues/322)) ([f12083d](https://github.com/fjpulidop/specrails-core/commit/f12083d88883e24029b0eb862bf6753c8ba8c069))

## [4.11.0](https://github.com/fjpulidop/specrails-core/compare/v4.10.1...v4.11.0) (2026-07-03)


### Features

* **implement:** honour SPECRAILS_GIT_AUTO=false so a host can own version control ([#320](https://github.com/fjpulidop/specrails-core/issues/320)) ([3867289](https://github.com/fjpulidop/specrails-core/commit/386728975422434442f5e37bb0e55605d426543e))

## [4.10.1](https://github.com/fjpulidop/specrails-core/compare/v4.10.0...v4.10.1) (2026-06-29)


### Bug Fixes

* **implement:** make pipeline local-tickets-only; drop GitHub/JIRA branching ([#318](https://github.com/fjpulidop/specrails-core/issues/318)) ([04edd2c](https://github.com/fjpulidop/specrails-core/commit/04edd2c97de26de0e00fe2094052dd9321e0cbca))

## [4.10.0](https://github.com/fjpulidop/specrails-core/compare/v4.9.1...v4.10.0) (2026-06-19)


### Features

* **init:** install in-repo by default; relocate only for desktop/--relocate (re-land [#313](https://github.com/fjpulidop/specrails-core/issues/313)) ([#316](https://github.com/fjpulidop/specrails-core/issues/316)) ([b60fbb1](https://github.com/fjpulidop/specrails-core/commit/b60fbb165e7179d0cdd02743961e5a2adc0ac521))


### Miscellaneous

* remove the team-agents feature (agent_teams + team-* commands) ([#312](https://github.com/fjpulidop/specrails-core/issues/312)) ([24a416d](https://github.com/fjpulidop/specrails-core/commit/24a416ddec0ba139abf8bc27a7bca50abb1b0648))

## [4.9.1](https://github.com/fjpulidop/specrails-core/compare/v4.9.0...v4.9.1) (2026-06-19)


### Bug Fixes

* **update:** add --provider flag so multi-provider workspaces update the right provider ([#309](https://github.com/fjpulidop/specrails-core/issues/309)) ([e560006](https://github.com/fjpulidop/specrails-core/commit/e5600066b824ea826ca52aa761c1fa1cc6124109))


### Miscellaneous

* gitignore the dogfood .claude/ (drifts under relocate-artifacts) ([#310](https://github.com/fjpulidop/specrails-core/issues/310)) ([d18e456](https://github.com/fjpulidop/specrails-core/commit/d18e456b07bbf2dad86e81c8dc69883ec9394f7d))

## [4.9.0](https://github.com/fjpulidop/specrails-core/compare/v4.8.2...v4.9.0) (2026-06-19)


### Features

* relocate artifacts to $HOME + install framework once (bundled) ([#305](https://github.com/fjpulidop/specrails-core/issues/305)) ([cabaaa2](https://github.com/fjpulidop/specrails-core/commit/cabaaa23ff6efdf938eef591c8e92fecc771cc61))

## [4.8.2](https://github.com/fjpulidop/specrails-core/compare/v4.8.1...v4.8.2) (2026-06-18)


### Bug Fixes

* **installer:** make Gemini rails work end-to-end (skills, headless agent loading, TUI, orchestration gates) ([#303](https://github.com/fjpulidop/specrails-core/issues/303)) ([a7544d9](https://github.com/fjpulidop/specrails-core/commit/a7544d97462314c5348ecbb1507a3afce23489e0))

## [4.8.1](https://github.com/fjpulidop/specrails-core/compare/v4.8.0...v4.8.1) (2026-06-17)


### Bug Fixes

* **installer:** default Gemini scaffold model to gemini-3.5-flash ([#301](https://github.com/fjpulidop/specrails-core/issues/301)) ([be22ed7](https://github.com/fjpulidop/specrails-core/commit/be22ed70924c59cecabd7e76c3d987f4de9527f9))

## [4.8.0](https://github.com/fjpulidop/specrails-core/compare/v4.7.2...v4.8.0) (2026-06-17)


### Features

* **installer:** Gemini provider target — foundation (detection + OpenSpec) ([#299](https://github.com/fjpulidop/specrails-core/issues/299)) ([8f730f8](https://github.com/fjpulidop/specrails-core/commit/8f730f8b0ca4eb04115af7da9172d3c76502eaed))

## [4.7.2](https://github.com/fjpulidop/specrails-core/compare/v4.7.1...v4.7.2) (2026-06-12)


### Bug Fixes

* rename specrails-hub references to specrails-desktop ([#292](https://github.com/fjpulidop/specrails-core/issues/292)) ([e040f87](https://github.com/fjpulidop/specrails-core/commit/e040f87b7e494c0a1730c3d08e67d8614fad7e1e))

## [4.7.1](https://github.com/fjpulidop/specrails-core/compare/v4.7.0...v4.7.1) (2026-06-10)


### Bug Fixes

* audit H1 quick wins — single-build CI + committed lockfile, ajv runtime dep, drop dead perf-check ([#290](https://github.com/fjpulidop/specrails-core/issues/290)) ([b0e2392](https://github.com/fjpulidop/specrails-core/commit/b0e2392c697f32cfef6109af1a2821e5f322d7e0))

## [4.7.0](https://github.com/fjpulidop/specrails-core/compare/v4.6.6...v4.7.0) (2026-06-06)


### Features

* **agents:** force unattended execution of official opsx skills ([#286](https://github.com/fjpulidop/specrails-core/issues/286)) ([f76f099](https://github.com/fjpulidop/specrails-core/commit/f76f0997b221d97701517486f0a03b7a8970ee3f))

## [4.6.6](https://github.com/fjpulidop/specrails-core/compare/v4.6.5...v4.6.6) (2026-06-05)


### Code Refactoring

* **templates:** migrate skills templates to slash commands + drive OpenSpec via /opsx:* ([#284](https://github.com/fjpulidop/specrails-core/issues/284)) ([10f5b4c](https://github.com/fjpulidop/specrails-core/commit/10f5b4c822601aac7d8742aa89bbc2d3eee0febb))

## [4.6.5](https://github.com/fjpulidop/specrails-core/compare/v4.6.4...v4.6.5) (2026-06-05)


### Code Refactoring

* **templates:** migrate skills templates to commands ([#282](https://github.com/fjpulidop/specrails-core/issues/282)) ([b5fa366](https://github.com/fjpulidop/specrails-core/commit/b5fa366caaa701924f7d5ad7f31242e068ab3ac6))

## [4.6.4](https://github.com/fjpulidop/specrails-core/compare/v4.6.3...v4.6.4) (2026-06-01)


### Bug Fixes

* unify version source on package.json, drop stale VERSION file ([#279](https://github.com/fjpulidop/specrails-core/issues/279)) ([885a7f1](https://github.com/fjpulidop/specrails-core/commit/885a7f11f061f7b163277f1ff521db109877dc39))

## [4.6.3](https://github.com/fjpulidop/specrails-core/compare/v4.6.2...v4.6.3) (2026-06-01)


### Bug Fixes

* **agents:** enforce OpenSpec lifecycle commands in sr-architect/developer/reviewer ([#277](https://github.com/fjpulidop/specrails-core/issues/277)) ([65b8183](https://github.com/fjpulidop/specrails-core/commit/65b8183f77ebbb213b8816cd6e19285fdface3ae))

## [4.6.2](https://github.com/fjpulidop/specrails-core/compare/v4.6.1...v4.6.2) (2026-05-21)


### Bug Fixes

* **release:** re-publish 4.6.1 contents under 4.6.2 ([#274](https://github.com/fjpulidop/specrails-core/issues/274)) ([1f19cda](https://github.com/fjpulidop/specrails-core/commit/1f19cda0b09034d1d403542487109f35a926cfd3))

## [4.6.1](https://github.com/fjpulidop/specrails-core/compare/v4.6.0...v4.6.1) (2026-05-21)


### Bug Fixes

* **release:** re-publish 4.6.0 contents under 4.6.1 ([1ca4032](https://github.com/fjpulidop/specrails-core/commit/1ca4032e4f15abe9f94769126b9fc131e4f740f1))

## [4.6.0](https://github.com/fjpulidop/specrails-core/compare/v4.5.0...v4.6.0) (2026-05-21)


### Features

* **codex:** codex-native provider end-to-end ([b95bb33](https://github.com/fjpulidop/specrails-core/commit/b95bb33f4eac0eaad895c55250af512936f53bc2))

## [4.5.0](https://github.com/fjpulidop/specrails-core/compare/v4.4.0...v4.5.0) (2026-05-05)


### Features

* **agents:** MCP-First tool selection (mandatory check before code reads) ([#266](https://github.com/fjpulidop/specrails-core/issues/266)) ([df311eb](https://github.com/fjpulidop/specrails-core/commit/df311eb0bc3cf0fc7b31e038a70cb3874d0f2ba5))

## [4.4.0](https://github.com/fjpulidop/specrails-core/compare/v4.3.0...v4.4.0) (2026-05-05)


### Features

* **agents:** teach sr-* agents to prefer MCP semantic-navigation tools ([#264](https://github.com/fjpulidop/specrails-core/issues/264)) ([c6f2699](https://github.com/fjpulidop/specrails-core/commit/c6f269975b5e0f2dedf23ae3b7808c6efd87cf2f))

## [4.3.0](https://github.com/fjpulidop/specrails-core/compare/v4.2.1...v4.3.0) (2026-04-30)


### Features

* add /specrails:explore-spec interactive command ([#262](https://github.com/fjpulidop/specrails-core/issues/262)) ([99be70d](https://github.com/fjpulidop/specrails-core/commit/99be70d110e86c2b020983fc739d7ec7d748ef34))

## [4.2.1](https://github.com/fjpulidop/specrails-core/compare/v4.2.0...v4.2.1) (2026-04-26)


### Miscellaneous

* update test tooling security ([#258](https://github.com/fjpulidop/specrails-core/issues/258)) ([3ae7697](https://github.com/fjpulidop/specrails-core/commit/3ae7697e3f46b61a237fbbad228d60fb1fb242f0))

## [4.2.0](https://github.com/fjpulidop/specrails-core/compare/v4.1.1...v4.2.0) (2026-04-26)


### Features

* **installer:** cross-platform installer (Node port) — design proposal ([#256](https://github.com/fjpulidop/specrails-core/issues/256)) ([620f16f](https://github.com/fjpulidop/specrails-core/commit/620f16f0b448e9c2b633cb7e42d9f79f64fc9674))

## [4.1.1](https://github.com/fjpulidop/specrails-core/compare/v4.1.0...v4.1.1) (2026-04-23)


### Miscellaneous

* bump version to 4.1.1 ([#254](https://github.com/fjpulidop/specrails-core/issues/254)) ([f0f0934](https://github.com/fjpulidop/specrails-core/commit/f0f09343ce6d23a0f733553c882cc9f2f9e003e2))

## [4.1.0](https://github.com/fjpulidop/specrails-core/compare/v4.0.8...v4.1.0) (2026-04-23)


### Features

* profile-aware implement pipeline (v4.1.0) ([#252](https://github.com/fjpulidop/specrails-core/issues/252)) ([c0bc961](https://github.com/fjpulidop/specrails-core/commit/c0bc961ca5a582c455a10dbf222e9b1bf739f546))

## [4.0.8](https://github.com/fjpulidop/specrails-core/compare/v4.0.7...v4.0.8) (2026-04-21)


### Bug Fixes

* **release:** sync VERSION file to 4.0.7 and auto-update on future releases ([#250](https://github.com/fjpulidop/specrails-core/issues/250)) ([d34e1cf](https://github.com/fjpulidop/specrails-core/commit/d34e1cf6cb5443d286bb2e1f642f7b37ed960993))

## [4.0.7](https://github.com/fjpulidop/specrails-core/compare/v4.0.6...v4.0.7) (2026-04-21)


### Bug Fixes

* **implement:** emit final summary only after all parallel developers complete ([#248](https://github.com/fjpulidop/specrails-core/issues/248)) ([caf9530](https://github.com/fjpulidop/specrails-core/commit/caf95303bd3bd31dc1abf4cf096a54edbdfc031b))

## [4.0.6](https://github.com/fjpulidop/specrails-core/compare/v4.0.5...v4.0.6) (2026-04-19)


### Bug Fixes

* **release:** remove invalid version-txt updater from release-please config ([#245](https://github.com/fjpulidop/specrails-core/issues/245)) ([db76a6f](https://github.com/fjpulidop/specrails-core/commit/db76a6ff56acf16ca77f8ecad814f2bee27a4140))
* **release:** sync VERSION with package.json via version-txt updater ([#242](https://github.com/fjpulidop/specrails-core/issues/242)) ([3c858be](https://github.com/fjpulidop/specrails-core/commit/3c858bec5dc3dcabbbf6297199d1efc697e06066))


### Miscellaneous

* **codex:** disable Codex install + add Coming Soon notices ([#244](https://github.com/fjpulidop/specrails-core/issues/244)) ([3faf652](https://github.com/fjpulidop/specrails-core/commit/3faf652e5f12a1cea77581368573d4002ff67490))

## [4.0.5](https://github.com/fjpulidop/specrails-core/compare/v4.0.4...v4.0.5) (2026-04-17)


### Bug Fixes

* **install:** use correct OpenSpec npm package name ([#240](https://github.com/fjpulidop/specrails-core/issues/240)) ([ab5aef7](https://github.com/fjpulidop/specrails-core/commit/ab5aef74c6d7e073a9565bdcb00de39764791f55))

## [4.0.4](https://github.com/fjpulidop/specrails-core/compare/v4.0.3...v4.0.4) (2026-04-17)


### Documentation

* **readme:** refresh README and drop Claude Code plugin path ([#238](https://github.com/fjpulidop/specrails-core/issues/238)) ([39cb1fa](https://github.com/fjpulidop/specrails-core/commit/39cb1fa7e42fedcb371638272e4b9cc4fed273ff))

## [4.0.3](https://github.com/fjpulidop/specrails-core/compare/v4.0.2...v4.0.3) (2026-04-17)


### Documentation

* **readme:** add Ko-fi donate link above License ([#236](https://github.com/fjpulidop/specrails-core/issues/236)) ([10c5f5b](https://github.com/fjpulidop/specrails-core/commit/10c5f5becf440eac4dc9faa1d5ae8bfb4b3537c6))

## [4.0.2](https://github.com/fjpulidop/specrails-core/compare/v4.0.1...v4.0.2) (2026-04-15)


### Bug Fixes

* add completion guards to prevent early exit after developer phase ([#234](https://github.com/fjpulidop/specrails-core/issues/234)) ([31b367c](https://github.com/fjpulidop/specrails-core/commit/31b367c60aeea0417d417ebeb443e01585d0a48d))

## [4.0.1](https://github.com/fjpulidop/specrails-core/compare/v4.0.0...v4.0.1) (2026-04-13)


### Bug Fixes

* add explicit subagent_type to all agent launches in implement pipeline ([#232](https://github.com/fjpulidop/specrails-core/issues/232)) ([9df4841](https://github.com/fjpulidop/specrails-core/commit/9df4841e169c79ff4609aaf54363700f52bfa544))


### Miscellaneous

* **main:** release 4.0.0 ([#228](https://github.com/fjpulidop/specrails-core/issues/228)) ([624562e](https://github.com/fjpulidop/specrails-core/commit/624562ea22f8a94f8bfc45298fe8808af87015f6))

## [4.0.0](https://github.com/fjpulidop/specrails-core/compare/v3.8.2...v4.0.0) (2026-04-12)


### ⚠ BREAKING CHANGES

* All commands renamed from /<name> to /sr:<name>. All agent files renamed from <name>.md to sr-<name>.md. Existing installations are auto-migrated by update.sh.

### Features

* add --provider CLI flag to install.sh arg parser (SPEA-517) ([44dac30](https://github.com/fjpulidop/specrails-core/commit/44dac30b6bd5de7a3bfa94da3625f2246c659c1a))
* add --root-dir parameter to install.sh for monorepo support ([77cd24b](https://github.com/fjpulidop/specrails-core/commit/77cd24bdc805c884532c8e25b028ee0ed210a031))
* add --version / -V global flag to CLI ([#227](https://github.com/fjpulidop/specrails-core/issues/227)) ([7ccb201](https://github.com/fjpulidop/specrails-core/commit/7ccb201925f5160046b543769f1c1b3daf368e4c))
* add --yes flag to install.sh for non-interactive mode ([29173cd](https://github.com/fjpulidop/specrails-core/commit/29173cdca11c9b02f0a91eb59efd7dd64ae4ff79))
* add .specrails/agents.yaml config and specrails:reconfig command (SPEA-738) ([#216](https://github.com/fjpulidop/specrails-core/issues/216)) ([d96c3aa](https://github.com/fjpulidop/specrails-core/commit/d96c3aa07e2a656f04cb656487b52028d07f097d))
* add /sr:propose-feature command template for Feature Proposal Modal ([756ed30](https://github.com/fjpulidop/specrails-core/commit/756ed3061091bd532f8e7c6558cfa52fa5297ae9))
* add agent confidence scoring & validation framework ([#37](https://github.com/fjpulidop/specrails-core/issues/37)) ([b95f97f](https://github.com/fjpulidop/specrails-core/commit/b95f97fda91f8fedd4b9f75dcebe327023a73e23))
* add agent personality customization (backlog [#15](https://github.com/fjpulidop/specrails-core/issues/15)) ([#115](https://github.com/fjpulidop/specrails-core/issues/115)) ([f87e2dd](https://github.com/fjpulidop/specrails-core/commit/f87e2dd8520331e2b9662ae74f49a444386a7d0e))
* add agent post-mortem & failure learning loop ([#39](https://github.com/fjpulidop/specrails-core/issues/39)) ([e6c519a](https://github.com/fjpulidop/specrails-core/commit/e6c519a3e5e349293dfb7b7365b861269ff4e7e5))
* add agent workflow system and product-driven development setup ([98ab9f5](https://github.com/fjpulidop/specrails-core/commit/98ab9f520b9559ac059234e0d5a21ceb347d918d))
* add AI-powered in-context help system ([#45](https://github.com/fjpulidop/specrails-core/issues/45)) ([bd0a337](https://github.com/fjpulidop/specrails-core/commit/bd0a3373f4cf4e16aaed56a703d2351f41be1c18))
* add automated test writer agent (Phase 3c in implement pipeline) ([959b485](https://github.com/fjpulidop/specrails-core/commit/959b48530f9954940810654c8b98447bed5f5af3))
* add backlog sync conflict detection ([#41](https://github.com/fjpulidop/specrails-core/issues/41)) ([0bb1421](https://github.com/fjpulidop/specrails-core/commit/0bb14211c16a5e53e7497589c36b30cc99afcaff))
* add backwards compatibility impact analyzer ([#44](https://github.com/fjpulidop/specrails-core/issues/44)) ([13255d8](https://github.com/fjpulidop/specrails-core/commit/13255d8af4cc6ebe9d506d936d1d0e8ab754788f))
* add batch implementation orchestrator (/batch-implement) ([eb2a81b](https://github.com/fjpulidop/specrails-core/commit/eb2a81b0d757789f0e40f8e31a451dcd3a62b5d3))
* add column headers to RecentJobs table ([42c33de](https://github.com/fjpulidop/specrails-core/commit/42c33de52440c7ae6c6362786810157628e3a80f))
* add coverage tooling + expand test coverage ([#177](https://github.com/fjpulidop/specrails-core/issues/177)) ([1e0eab4](https://github.com/fjpulidop/specrails-core/commit/1e0eab4dbaef323b3435114df991c28106d6dca5))
* add date range filter to RecentJobs ([6151321](https://github.com/fjpulidop/specrails-core/commit/6151321d2eb90d3871dd4accccef1e775ea2bbea))
* add doc-sync agent for automated documentation updates ([#7](https://github.com/fjpulidop/specrails-core/issues/7)) ([66f18ac](https://github.com/fjpulidop/specrails-core/commit/66f18ac0bdfd7603fe4dd545459816ad934493bb))
* add dual permissions config generation for Codex support (SPEA-508) ([7d32bcf](https://github.com/fjpulidop/specrails-core/commit/7d32bcff647abec7b1a5076f28b2439658ea5f6d))
* add dual-format agent generation for Codex compatibility (SPEA-509) ([7b398fd](https://github.com/fjpulidop/specrails-core/commit/7b398fd483d12e34362a678a03a877af9da754d3))
* add health-check dashboard command for quality monitoring ([#9](https://github.com/fjpulidop/specrails-core/issues/9)) ([4b1e846](https://github.com/fjpulidop/specrails-core/commit/4b1e8468d7edf89af569d149f0039319d13d7aa8))
* add JIRA integration for project labels and epic grouping ([ec054a4](https://github.com/fjpulidop/specrails-core/commit/ec054a4e5647c7536c3d43beb4755f8a734e5882))
* add job queueing with kill support to web-manager ([#59](https://github.com/fjpulidop/specrails-core/issues/59)) ([d5f735c](https://github.com/fjpulidop/specrails-core/commit/d5f735c4a772f6759d39e008d3ae13aade000834))
* add local ticket management system (Phase 1.1-1.2) ([#183](https://github.com/fjpulidop/specrails-core/issues/183)) ([8fb4dce](https://github.com/fjpulidop/specrails-core/commit/8fb4dce4bc31d7622ac11f963431a99a02a256d2))
* add local ticket provider to command templates (Phase 1.4) ([#184](https://github.com/fjpulidop/specrails-core/issues/184)) ([73e3ef5](https://github.com/fjpulidop/specrails-core/commit/73e3ef536371d4c50a1c6e05f25ddd1d176c3c64))
* add npm package distribution channel ([c26f11e](https://github.com/fjpulidop/specrails-core/commit/c26f11ef70117c3e7d763c9906298242c562f058))
* add provider detection and directory abstraction for Codex support (SPEA-506) ([a8a06f5](https://github.com/fjpulidop/specrails-core/commit/a8a06f502e4727ee5d7151cc49972f0076eae693))
* add refactor-recommender command for tech debt analysis ([#11](https://github.com/fjpulidop/specrails-core/issues/11)) ([48d5611](https://github.com/fjpulidop/specrails-core/commit/48d5611336fb447c39a3f444dadb9aadd766bf2e))
* add smart failure recovery and retry to implement pipeline ([a86dd6d](https://github.com/fjpulidop/specrails-core/commit/a86dd6d8108630418487ff1f70409696af890818))
* add smart feature ordering & dependency detection ([#38](https://github.com/fjpulidop/specrails-core/issues/38)) ([ada7d2c](https://github.com/fjpulidop/specrails-core/commit/ada7d2c6dc0ccd9d55e2137d7e361c2dd3ab4610))
* add smart merge conflict resolver for multi-feature pipelines ([a4c97ad](https://github.com/fjpulidop/specrails-core/commit/a4c97ad4c9a6086f634f45249e41286a02f194fa)), closes [#3](https://github.com/fjpulidop/specrails-core/issues/3)
* add specialized layer reviewers for frontend, backend, and security ([#40](https://github.com/fjpulidop/specrails-core/issues/40)) ([91ea217](https://github.com/fjpulidop/specrails-core/commit/91ea217fc2a0a9b1d71815cb3f83255ae917b908))
* add SQLite persistence and stream-json parsing to web-manager ([#57](https://github.com/fjpulidop/specrails-core/issues/57)) ([85a68b8](https://github.com/fjpulidop/specrails-core/commit/85a68b8332048d2e38e0b722a48cb76583ac4cd5))
* add sr Claude Code plugin package (SPEA-711) ([#202](https://github.com/fjpulidop/specrails-core/issues/202)) ([9ed6eaa](https://github.com/fjpulidop/specrails-core/commit/9ed6eaa37b60ff46689b20f5dd44ad6e1f7735fb))
* add sr- prefix namespace to all agents and sr: namespace to commands ([e86f0ed](https://github.com/fjpulidop/specrails-core/commit/e86f0ede6037a066a9259be50e846981dd8159e4))
* add srm CLI wrapper for terminal-to-web-manager bridge ([#58](https://github.com/fjpulidop/specrails-core/issues/58)) ([4e6dc58](https://github.com/fjpulidop/specrails-core/commit/4e6dc58652de8b05223ac93f48c9d4552e0c9113))
* add standalone /sr:test command and test writer integration ([#166](https://github.com/fjpulidop/specrails-core/issues/166)) ([c315363](https://github.com/fjpulidop/specrails-core/commit/c315363aa39f11b5d9fc1d6b7ae3e123e7dcf301)), closes [#6](https://github.com/fjpulidop/specrails-core/issues/6)
* add status filter, job details, and clear jobs modal to RecentJobs ([f75f123](https://github.com/fjpulidop/specrails-core/commit/f75f123bd21b61f327da22c20bdd2028182dcc74))
* add versioning and update system for specrails installations ([b4a6a16](https://github.com/fjpulidop/specrails-core/commit/b4a6a16b496695ef71df2b04eec8e4a21c9938e6))
* add web manager MVP - Pipeline Monitor dashboard ([54b8e68](https://github.com/fjpulidop/specrails-core/commit/54b8e683057c076b05ae14d82aba7d0c04d884d3)), closes [#29](https://github.com/fjpulidop/specrails-core/issues/29)
* **agents:** add performance regression detector agent and CI workflow ([#133](https://github.com/fjpulidop/specrails-core/issues/133)) ([693d6ef](https://github.com/fjpulidop/specrails-core/commit/693d6efce2ab854063759db13fa234f9a6663fa5))
* **agents:** enhance sr-doc-sync with drift detection and severity ([56e9280](https://github.com/fjpulidop/specrails-core/commit/56e9280462bbf1afc64eff4fc8f1e2d063c24359))
* chat panel ([#79](https://github.com/fjpulidop/specrails-core/issues/79)) and analytics dashboard ([#80](https://github.com/fjpulidop/specrails-core/issues/80)) ([1a4bea5](https://github.com/fjpulidop/specrails-core/commit/1a4bea51c4b14d9bd9acb2b39ce1621cdf413c73))
* Codex skills installer + Agent Teams commands ([#176](https://github.com/fjpulidop/specrails-core/issues/176)) ([a4ef830](https://github.com/fjpulidop/specrails-core/commit/a4ef83003548acadf00b27f400dea04243f8c7bf))
* **commands:** add /sr:memory-inspect agent memory inspector ([#119](https://github.com/fjpulidop/specrails-core/issues/119)) ([e81bc29](https://github.com/fjpulidop/specrails-core/commit/e81bc29b15b2698dc8aaaee1c94db9a4da755eb5))
* **commands:** add /sr:opsx-diff change diff visualizer (backlog [#16](https://github.com/fjpulidop/specrails-core/issues/16)) ([#122](https://github.com/fjpulidop/specrails-core/issues/122)) ([5109726](https://github.com/fjpulidop/specrails-core/commit/5109726a81efc18b93fce3334f3d0f9e4bd4cd8f))
* **commands:** add /sr:retry smart failure recovery ([#117](https://github.com/fjpulidop/specrails-core/issues/117)) ([2cf08d4](https://github.com/fjpulidop/specrails-core/commit/2cf08d4fcf8de7c27e4257ac040838af235b821d))
* **commands:** add /sr:telemetry agent telemetry & cost tracking ([#123](https://github.com/fjpulidop/specrails-core/issues/123)) ([38eea04](https://github.com/fjpulidop/specrails-core/commit/38eea04dbb1d3ed5d5a5b13eb8819e9b96853d90))
* **commands:** add /sr:vpc-drift VPC persona drift detection (backlog [#12](https://github.com/fjpulidop/specrails-core/issues/12)) ([#120](https://github.com/fjpulidop/specrails-core/issues/120)) ([49ac863](https://github.com/fjpulidop/specrails-core/commit/49ac863fbc88f7eab9a5fdff2942d1df85130b18))
* **commands:** add smart merge conflict resolver (backlog [#3](https://github.com/fjpulidop/specrails-core/issues/3)) ([#134](https://github.com/fjpulidop/specrails-core/issues/134)) ([562b237](https://github.com/fjpulidop/specrails-core/commit/562b23720a5d35f703effb830ddbdc22590fda6e))
* **commands:** add VPC context-aware scoring to refactor-recommender ([5c6fbfa](https://github.com/fjpulidop/specrails-core/commit/5c6fbfa1a2521dd64b191dbdb815b25bc3b1d3b7))
* **commands:** add VPC context-aware scoring to refactor-recommender ([#135](https://github.com/fjpulidop/specrails-core/issues/135)) ([ad0c195](https://github.com/fjpulidop/specrails-core/commit/ad0c1953059309906d76125f5bef615a54cc5e1c))
* **commands:** extend /sr:health-check with static code analysis ([#109](https://github.com/fjpulidop/specrails-core/issues/109)) ([3ab3fde](https://github.com/fjpulidop/specrails-core/commit/3ab3fdee48f97e07a9005bab96116c5536257a60))
* complete UI/UX redesign of web-manager with Tailwind + shadcn/ui ([#69](https://github.com/fjpulidop/specrails-core/issues/69)) ([2993e8b](https://github.com/fjpulidop/specrails-core/commit/2993e8bedaacd4d0b1794b0c8d33f88b2aecd4b4))
* dynamic pipeline phases per command and fix log streaming ([bc1ef91](https://github.com/fjpulidop/specrails-core/commit/bc1ef912ab2470661127d65fd975e39df46842ea))
* full wizard as /setup default, --lite for quick mode (SPEA-697/698) ([#188](https://github.com/fjpulidop/specrails-core/issues/188)) ([96a7e6c](https://github.com/fjpulidop/specrails-core/commit/96a7e6cd7884ec15d454e7f74998c752ad1f465e))
* implement security reviewer agent, dry-run mode, and OSS maintainer persona ([2a17c68](https://github.com/fjpulidop/specrails-core/commit/2a17c6811d8779a140057ab56ea5acfc56bf8805))
* integrate web manager notifications into implement pipeline ([a64e7c2](https://github.com/fjpulidop/specrails-core/commit/a64e7c2aeb1b7ef9cb39bc8a5b8511847e91fe60))
* migrate /sr:* commands to Skills format for Codex compatibility (SPEA-507) ([c080b31](https://github.com/fjpulidop/specrails-core/commit/c080b310c1934316577406028fc5067ddb141944))
* **onboarding:** specrails-core Onboarding v1 (RFC-001) ([e08dda5](https://github.com/fjpulidop/specrails-core/commit/e08dda520a23060a8af89bd2047661cd1f9b1b95))
* **product:** formalize OSS Maintainer persona Kai (backlog [#13](https://github.com/fjpulidop/specrails-core/issues/13)) ([#124](https://github.com/fjpulidop/specrails-core/issues/124)) ([f3d58e1](https://github.com/fjpulidop/specrails-core/commit/f3d58e1071307b200178d59940543bebfcfc47fb))
* Quick tier direct install with VPC exclusions (SPEA-738, SPEA-741) ([#220](https://github.com/fjpulidop/specrails-core/issues/220)) ([4e463e4](https://github.com/fjpulidop/specrails-core/commit/4e463e47a7b560a22095b8dd1e7f485b9c590e8b))
* rename package to specrails-core, add CI/CD release pipeline ([def4013](https://github.com/fjpulidop/specrails-core/commit/def40135e58b2ae52d47109faff228081b4ec77f))
* rename product-backlog and update-product-driven-backlog commands ([#209](https://github.com/fjpulidop/specrails-core/issues/209)) ([b2a4968](https://github.com/fjpulidop/specrails-core/commit/b2a4968c0011f631d480f32e7897d2fdeff3e66d))
* rename product-backlog and update-product-driven-backlog commands (SPEA-719) ([b2a4968](https://github.com/fjpulidop/specrails-core/commit/b2a4968c0011f631d480f32e7897d2fdeff3e66d))
* **setup:** extend /setup --update to check command template checksums ([#126](https://github.com/fjpulidop/specrails-core/issues/126)) ([55c9743](https://github.com/fjpulidop/specrails-core/commit/55c97439ad9b250abcf0bd2bd945a60b33759969))
* sync dynamic pipeline + markdown log viewer to templates ([12cc945](https://github.com/fjpulidop/specrails-core/commit/12cc9455b3e42ff8f5863c2b53dbd0b4e0f41a89))
* TUI installer + /specrails:enrich command (SPEA-742, SPEA-743) ([#218](https://github.com/fjpulidop/specrails-core/issues/218)) ([9576c51](https://github.com/fjpulidop/specrails-core/commit/9576c5161831d3e381b230d22982e8108f277892))
* upgrade integration-contract to v2.0 for dual-CLI support (SPEA-510) ([f92168d](https://github.com/fjpulidop/specrails-core/commit/f92168d9bbc289a2e5df94df499019e147d5b7f1))
* **web-manager:** add zombie job detection and auto-termination ([#128](https://github.com/fjpulidop/specrails-core/issues/128)) ([0f8c718](https://github.com/fjpulidop/specrails-core/commit/0f8c71876d4e191eb2c9cbbfc67c73de0eb9a462))
* wire sr-security-reviewer into /setup command ([3bdc229](https://github.com/fjpulidop/specrails-core/commit/3bdc229a8aa8306451ec0ca918943c37b5777300))
* wire sr-test-writer into /setup command ([dcb82ec](https://github.com/fjpulidop/specrails-core/commit/dcb82ec25f3d93b1e578d0963339af405d71e717))


### Bug Fixes

* add border-radius to glass-card utility ([5b7deb3](https://github.com/fjpulidop/specrails-core/commit/5b7deb398ba424d5ac67a6400cfe468559ca28c1))
* add card background and border-radius to RecentJobs ([7213288](https://github.com/fjpulidop/specrails-core/commit/72132883ca61ea118308e1d128d661df5a3c3312))
* add gap-check logic to /setup for idempotent re-runs (SPEA-472) ([3bdc7c2](https://github.com/fjpulidop/specrails-core/commit/3bdc7c25bbff2db8b508dacfb69239fd69f7613e))
* add missing -e flag to echo in installer prompt ([#35](https://github.com/fjpulidop/specrails-core/issues/35)) ([68c3e1b](https://github.com/fjpulidop/specrails-core/commit/68c3e1b70bc26e6337d612710be38f42bea2d010))
* add missing deps to web-manager template causing broken styles ([5ca88d0](https://github.com/fjpulidop/specrails-core/commit/5ca88d0d8d8a25b7864f8b9b8ecaec0cd5a09906))
* add missing Dracula color variables and utility classes to globals.css ([2e8f745](https://github.com/fjpulidop/specrails-core/commit/2e8f745840965742e98e364f4ba74a625621bb39))
* add propose-spec command to setup installation flow ([e34ac4b](https://github.com/fjpulidop/specrails-core/commit/e34ac4b0ee25c49ffdc10148878d9afe40eb1f89))
* adjust collapsed chat icon to pt-6 ([a186f59](https://github.com/fjpulidop/specrails-core/commit/a186f59c9f9d08372a77353fbd83cef55d7a92c4))
* align collapsed chat icon to top with breathing room ([517026c](https://github.com/fjpulidop/specrails-core/commit/517026c8e5bc3ad0fe4f1f97456010158a0d842d))
* align collapsed chat icon with page content header height ([a7dae7d](https://github.com/fjpulidop/specrails-core/commit/a7dae7db0d8e0f9ece1f9195aaa91859650353c5))
* auto-close GitHub issues when implement pipeline ships ([68ffd11](https://github.com/fjpulidop/specrails-core/commit/68ffd11a567b5eb2599a69381db5df0fb8583b59))
* cache dashboard data at module level to prevent flicker on navigation ([6fb4faa](https://github.com/fjpulidop/specrails-core/commit/6fb4faa8fb26367b94d2664b018285b027a4d45c))
* change default ports to 4200 (server) and 4201 (client) ([fb3a83f](https://github.com/fjpulidop/specrails-core/commit/fb3a83fc6306aa78fcfa666502a373a23d1fde55))
* **ci:** remove non-existent test-doctor.sh from test runner ([d84f6bf](https://github.com/fjpulidop/specrails-core/commit/d84f6bf85b1bb5fa132d528857f2049831ddaf60))
* **ci:** run actual test suite instead of suppressing all errors ([bc20972](https://github.com/fjpulidop/specrails-core/commit/bc20972f95c267b578ab16c42086b2e69313e766))
* clean up setup-templates after update when no /setup re-run needed ([e605027](https://github.com/fjpulidop/specrails-core/commit/e60502710602a77a432bcea8105ea1c3e2c9409d))
* **cli:** replace execSync with spawnSync to eliminate command injection ([32631d9](https://github.com/fjpulidop/specrails-core/commit/32631d98b19b17d8a4b91153a416a57d7fc673e6))
* configure release-please with config file and sync VERSION ([#197](https://github.com/fjpulidop/specrails-core/issues/197)) ([3d70bf1](https://github.com/fjpulidop/specrails-core/commit/3d70bf1fc06d4f4f80c9be5d148bf18b6afa742f))
* **core:** detect OAuth sessions in auth check (Claude Pro/Max users) ([be10d18](https://github.com/fjpulidop/specrails-core/commit/be10d18ae89b9de1d62906ccd49339b846b124b1))
* detect when update.sh runs from specrails source repo ([acc6d3e](https://github.com/fjpulidop/specrails-core/commit/acc6d3efdb8d479f6121312632d14f88ac4a8841))
* **docs:** remove DeckDex-contaminated documentation files ([#129](https://github.com/fjpulidop/specrails-core/issues/129)) ([0785f05](https://github.com/fjpulidop/specrails-core/commit/0785f05ae6386f2c2e2b2ce832a8217a3458cf08))
* **docs:** remove DeckDex-contaminated documentation files ([#131](https://github.com/fjpulidop/specrails-core/issues/131)) ([69aa4e9](https://github.com/fjpulidop/specrails-core/commit/69aa4e902532c5dbbd52d22de103fa17eea10ab5))
* expose phasesForCommand as public method on QueueManager ([b573964](https://github.com/fjpulidop/specrails-core/commit/b5739649c69981f87f955fe5819f928836f7956b))
* ImplementWizard always uses /sr:implement, never batch-implement ([3fc1626](https://github.com/fjpulidop/specrails-core/commit/3fc1626f0d13e4f4f1bdf6d123ff0192baa05774))
* ImplementWizard sends single command with all issues instead of one per issue ([9e7a701](https://github.com/fjpulidop/specrails-core/commit/9e7a701b590ff3223c514a3265412a5255886798))
* ImplementWizard uses /sr:batch-implement when multiple issues selected ([61d6154](https://github.com/fjpulidop/specrails-core/commit/61d6154346c3ef3002ce872bb58dd978a3c458f2))
* install Codex commands as Agent Skills ([#173](https://github.com/fjpulidop/specrails-core/issues/173)) ([0ae617c](https://github.com/fjpulidop/specrails-core/commit/0ae617c7b45c1f1239898386d43db2c0b97ceeaf))
* JobDetailPage uses shared WS_URL and stable useCallback for live logs ([ef53ddd](https://github.com/fjpulidop/specrails-core/commit/ef53ddd353effd83732119c4f4c2f70be24d5ede))
* LogViewer only renders log and result events to prevent duplicates ([9dda2d4](https://github.com/fjpulidop/specrails-core/commit/9dda2d41b377709fcd70b832d82b872a29c8fa53))
* lower collapsed chat icon padding to pt-8 ([44fb60d](https://github.com/fjpulidop/specrails-core/commit/44fb60df7a8ea45511839e4521f2fc226cc61841))
* make do_core and do_web_manager selective updates ([56f185c](https://github.com/fjpulidop/specrails-core/commit/56f185cdef7759bb1fec9e5881b23081214755ae))
* make job rows clickable instead of showing a View button ([eca7239](https://github.com/fjpulidop/specrails-core/commit/eca72396bbc162d230ce3b8dcd4c2a6e099fb85b))
* move propose-feature.md to templates/commands/sr/ ([fa78822](https://github.com/fjpulidop/specrails-core/commit/fa78822de6a9e06fe09ec67345745f01ced5454d))
* namespace /setup and /doctor as /specrails:setup and /specrails:doctor ([#205](https://github.com/fjpulidop/specrails-core/issues/205)) ([e30f057](https://github.com/fjpulidop/specrails-core/commit/e30f057b0d135eb2f6f4279d7f93332632a56315))
* navbar tooltips render above chat panel with z-50 ([40c64ff](https://github.com/fjpulidop/specrails-core/commit/40c64ffbda754084b5d483332c1d72f2951d14f2))
* pass command as single -p argument to claude CLI ([4a36d87](https://github.com/fjpulidop/specrails-core/commit/4a36d870e5e6b59aea76dc3030697d6137e09bc4))
* persist display text from structured events as log entries in DB ([eaa8770](https://github.com/fjpulidop/specrails-core/commit/eaa87702a0204f21a716508e221944434bdf6296))
* plugin validation errors + namespace migration (SPEA-706) ([#207](https://github.com/fjpulidop/specrails-core/issues/207)) ([2e3d4d8](https://github.com/fjpulidop/specrails-core/commit/2e3d4d881be827567900c2327bf32caee5c2d96a))
* prompt for target repo when installer runs from specrails source ([#33](https://github.com/fjpulidop/specrails-core/issues/33)) ([165390e](https://github.com/fjpulidop/specrails-core/commit/165390ed7d26ddcb80ec1b8e41415575fcf3af29))
* pull --rebase before push in Sync VERSION step (SPEA-438) ([b4408ed](https://github.com/fjpulidop/specrails-core/commit/b4408edb688344a2cf75936b1de3006def7a7b63))
* Quick install creates backlog config + fix propose-spec fallback (SPEA-750) ([#222](https://github.com/fjpulidop/specrails-core/issues/222)) ([aa5f7a1](https://github.com/fjpulidop/specrails-core/commit/aa5f7a12864f74252b82aaf7bde59fc8992addf7))
* Quick tier .gitignore, conditional filtering, and explanations dir (SPEA-741) ([#224](https://github.com/fjpulidop/specrails-core/issues/224)) ([ad3bddf](https://github.com/fjpulidop/specrails-core/commit/ad3bddf361f56bcd75f8aad853090fbd8f8c8108))
* relocate specrails metadata files to .specrails/ (SPEA-733) ([#214](https://github.com/fjpulidop/specrails-core/issues/214)) ([46d5c38](https://github.com/fjpulidop/specrails-core/commit/46d5c38b64cfdb7a50788866a00cd4200f6658a9))
* remove Active Job section from DashboardPage home ([b06192b](https://github.com/fjpulidop/specrails-core/commit/b06192bbe5ffdd5ad20e6521631edd9ebb7d98db))
* remove duplicate log entries by only using 'log' messages for live streaming ([1976680](https://github.com/fjpulidop/specrails-core/commit/19766809a0bb3b1545ce114febe229a776d93638))
* remove local keyword outside functions and add test suite ([9294a42](https://github.com/fjpulidop/specrails-core/commit/9294a42a51c61a1d12f3746db211b7fad1ebfa90))
* remove npm ci from workflows — package has no dependencies ([32b65e4](https://github.com/fjpulidop/specrails-core/commit/32b65e47bece78c6870ad806db7f787b5cdb7a90))
* remove unused destructured vars from DashboardPage after ActiveJob removal ([140ed17](https://github.com/fjpulidop/specrails-core/commit/140ed171e1dfc44fe1adea1d27d37ddd469edd44))
* replace generic Activity icon with Dracula-styled specrails wordmark ([9046d19](https://github.com/fjpulidop/specrails-core/commit/9046d196d4e645903da739d1cb0b09ce379ef720))
* replace generic dark theme with authentic Dracula colors ([acc6cd8](https://github.com/fjpulidop/specrails-core/commit/acc6cd8d7d7660d8009adabceda9f6c3170eb4c6))
* replace specrails.dev link with Docs button pointing to /docs ([f3dfc38](https://github.com/fjpulidop/specrails-core/commit/f3dfc38be19c5fe913557b996675defa999a0eaa))
* replace ugly rotated CHAT text with centered Dracula-styled icon ([da29d54](https://github.com/fjpulidop/specrails-core/commit/da29d54362f332ff05245ef5e7f6b5b8626473d4))
* resolve slash commands by reading skill markdown and substituting \$ARGUMENTS ([17ab964](https://github.com/fjpulidop/specrails-core/commit/17ab96475098823b8ef7ed980763307a91ce0b7f))
* route /jobs/:id to JobDetailPage instead of DashboardPage ([6fec149](https://github.com/fjpulidop/specrails-core/commit/6fec149aa2e06d68916797042aa74175818033f9))
* **security:** replace execSync+string-concat with spawnSync+argv array (HIGH-01) ([01e7b44](https://github.com/fjpulidop/specrails-core/commit/01e7b44391c31d01c0d7e007fb38fc4e5f3f7707))
* set include-component-in-tag to false for release-please ([#199](https://github.com/fjpulidop/specrails-core/issues/199)) ([49566eb](https://github.com/fjpulidop/specrails-core/commit/49566eb7b15f0eee37ed2f497cfc4e008ea4e5fb))
* setup wizard missing 5 commands from selection and generation ([176c8ad](https://github.com/fjpulidop/specrails-core/commit/176c8ad769fb9a5a5f3d364c7793c84a9709382e))
* stop closing issues at PR creation, rely on Closes #N on merge ([d945060](https://github.com/fjpulidop/specrails-core/commit/d945060fa055aa3d94d0d2c472c5c3fcad07e187))
* store local-tickets.json and backlog-config.json in .specrails/ instead of .claude/ ([#212](https://github.com/fjpulidop/specrails-core/issues/212)) ([f9409c2](https://github.com/fjpulidop/specrails-core/commit/f9409c2bc14da22e8c35be1818d76ade919db1f5))
* support Codex OAuth login in installer auth check ([#171](https://github.com/fjpulidop/specrails-core/issues/171)) ([dd286d2](https://github.com/fjpulidop/specrails-core/commit/dd286d238bcf5d76f4bd761de2402363f01dace1))
* support curl-pipe installation by detecting BASH_SOURCE absence ([3471f09](https://github.com/fjpulidop/specrails-core/commit/3471f09bf9538e6037dad6c5ad70ed3290bb9eed))
* suppress raw JSON noise from user/system events in log viewer ([409c315](https://github.com/fjpulidop/specrails-core/commit/409c31545893f3df403bcd8eb0494d16adf97d71))
* sync VERSION to 2.1.0 and move version tracking to release-please ([#168](https://github.com/fjpulidop/specrails-core/issues/168)) ([b26c9f0](https://github.com/fjpulidop/specrails-core/commit/b26c9f0c8247d519918a74b443679dca4576b679))
* **tests:** bypass Claude CLI/API key prereqs in install.sh test suite ([4d6bdb6](https://github.com/fjpulidop/specrails-core/commit/4d6bdb6a82a2c2a25c0735d9d5bf98694f8eb900))
* **tests:** replace ((X++)) with POSIX-safe arithmetic to fix CI ([c43c28c](https://github.com/fjpulidop/specrails-core/commit/c43c28c6283c5e5b6d8ec3e245eb289e1814e947))
* toast uses glass-card style instead of Sonner's default black background ([0d85c4a](https://github.com/fjpulidop/specrails-core/commit/0d85c4ab3413ad979b62f474b3d70e8efedb897b))
* update README and CLAUDE.md for specrails-core rename ([a3b21b1](https://github.com/fjpulidop/specrails-core/commit/a3b21b1bafcb653414195aab315a9ccde0198561))
* update remaining unprefixed /implement and /why refs in templates ([6495d4e](https://github.com/fjpulidop/specrails-core/commit/6495d4ecb2c67a439eba2e1292c94a647d8918ad))
* update.sh prompts/skills not tracked in manifest causing false "changed" reports ([24cdeff](https://github.com/fjpulidop/specrails-core/commit/24cdeff08d4a951150b5bf0c7f4a994d2327864d))
* update.sh skipped web-manager sync due to early version check exit ([c7854ac](https://github.com/fjpulidop/specrails-core/commit/c7854ac2c76fa6ed7ff26e370f21f919e8e17727))
* use content-aware checksums instead of version-only comparison ([f0c7826](https://github.com/fjpulidop/specrails-core/commit/f0c7826765598b465cf06995661f7dd95e55c146))
* use harmonious Dracula colors for status pie chart ([d67f616](https://github.com/fjpulidop/specrails-core/commit/d67f6163da307b0924703213c31dc8d6e2d9dd2d))
* use purple/pink/orange for DailyThroughput bar chart ([e4fb50b](https://github.com/fjpulidop/specrails-core/commit/e4fb50b6be5bacd1cc1830d177646cffecbb286f))
* use SharedWebSocket in JobDetailPage to prevent duplicate logs ([c2a8ff2](https://github.com/fjpulidop/specrails-core/commit/c2a8ff23bfbaf10d124e20b7d5ecb3446279eb0d))
* web-manager build script path and PostCSS parent conflict ([bba6a38](https://github.com/fjpulidop/specrails-core/commit/bba6a38e286a2f9ef9add6410f03485a7bba3295))
* widen RecentJobs column headers to prevent text overlap ([8d1b959](https://github.com/fjpulidop/specrails-core/commit/8d1b959ee0da0092b172c7ad7807ed4c27af6742))


### Code Refactoring

* move web manager to templates/ for installer distribution ([1ee20ab](https://github.com/fjpulidop/specrails-core/commit/1ee20abdfded3189ced26742c39ddbcfe2d27701))
* remove hub/dashboard-only openspec archives and specs ([#195](https://github.com/fjpulidop/specrails-core/issues/195)) ([eca985a](https://github.com/fjpulidop/specrails-core/commit/eca985a700f5fef67d2ca8e57bfa8e0b795ac3bb))
* remove sr:health-check skill template and references ([#193](https://github.com/fjpulidop/specrails-core/issues/193)) ([be7ca61](https://github.com/fjpulidop/specrails-core/commit/be7ca611bb4ca41563ebc36fe77c94d689aea3ae))
* remove web-manager template and hub integration artifacts ([#191](https://github.com/fjpulidop/specrails-core/issues/191)) ([0c6782c](https://github.com/fjpulidop/specrails-core/commit/0c6782c2d3c15242dd52e3e0bd1d83a4afccd2db))
* rename propose-feature to propose-spec across all references ([79813b5](https://github.com/fjpulidop/specrails-core/commit/79813b5e74e07fb22e2c4a7e12ce07788de7197b))
* resolve unresolved stack placeholders and update gitignore (SPEA-709) ([#196](https://github.com/fjpulidop/specrails-core/issues/196)) ([354c20e](https://github.com/fjpulidop/specrails-core/commit/354c20e23a153df0eeafc685eed1eec0c964c4ea))


### Documentation

* add Codex compatibility user docs and research ([38a0b72](https://github.com/fjpulidop/specrails-core/commit/38a0b72ae596ac5cfdb894c84f43489434889f08))
* add GitHub Discussions links to CONTRIBUTING.md ([fbe6bfe](https://github.com/fjpulidop/specrails-core/commit/fbe6bfe821fe151ba9af85308198fc99d988b188))
* add npx install method and list all 12 agents ([91f75bb](https://github.com/fjpulidop/specrails-core/commit/91f75bb6746b4effd11d1746e97d445437080514))
* add prioritized product backlog snapshot ([4cfc139](https://github.com/fjpulidop/specrails-core/commit/4cfc13930d8c5dc2ad30543a6f6be141b5c24a22))
* add user-facing launch documentation for specrails.dev ([ecf53b5](https://github.com/fjpulidop/specrails-core/commit/ecf53b54bb53b66d737010d9c310e10109c74a3c))
* consolidate getting-started guides and fix prerequisite contradictions ([#194](https://github.com/fjpulidop/specrails-core/issues/194)) ([a368bd8](https://github.com/fjpulidop/specrails-core/commit/a368bd8d11a5584af29d023261e7920decb04c30))
* document --dry-run / --preview mode for /sr:implement ([#108](https://github.com/fjpulidop/specrails-core/issues/108)) ([6d83f43](https://github.com/fjpulidop/specrails-core/commit/6d83f43980979c0d96315ce45374abed25970fc3))
* fix documentation inconsistencies and stale content ([#192](https://github.com/fjpulidop/specrails-core/issues/192)) ([adaeb70](https://github.com/fjpulidop/specrails-core/commit/adaeb707b1744214a63fca349e40e76d88ac3169))
* move user-facing docs to /docs and include in npm publish ([393fd1c](https://github.com/fjpulidop/specrails-core/commit/393fd1cec37851596f688c4ff43d20e23572a496))
* remove hub and dashboard references from documentation ([#190](https://github.com/fjpulidop/specrails-core/issues/190)) ([fdcb046](https://github.com/fjpulidop/specrails-core/commit/fdcb046ae4ab4c7732e020d2f9361853b23dc1a8))
* replace specrails@latest with specrails-core@latest in all install commands ([4e7adbb](https://github.com/fjpulidop/specrails-core/commit/4e7adbb74cfb5c6224788ed85d90513872f81b3d))
* rich npm page — badges, improved README structure and package metadata ([046aef0](https://github.com/fjpulidop/specrails-core/commit/046aef04c621e081f8f6d956a4b5dac348ba2ad4))
* update Codex documentation for dual-CLI support (SPEA-564) ([#170](https://github.com/fjpulidop/specrails-core/issues/170)) ([dbb2ef0](https://github.com/fjpulidop/specrails-core/commit/dbb2ef037a0f044c99ef134526249865017b01c3))
* update for sr plugin + /sr:* namespace (SPEA-713) ([#201](https://github.com/fjpulidop/specrails-core/issues/201)) ([bfaf619](https://github.com/fjpulidop/specrails-core/commit/bfaf6191d423fac99a922bdebc46a25873725a75))
* update local-tickets storage path from .claude/ to .specrails/ (SPEA-723) ([cf1560b](https://github.com/fjpulidop/specrails-core/commit/cf1560b5e6e211999536e87159b0211b30bf8629))


### Miscellaneous

* archive dynamic-pipeline-phases and feature-proposal-modal changes ([83ce753](https://github.com/fjpulidop/specrails-core/commit/83ce75372524dd74ef4940b7d3d90089aebdc893))
* bump version to 0.2.0 for sr-prefix breaking change ([aba0f32](https://github.com/fjpulidop/specrails-core/commit/aba0f32e1952eb89ae2aba0988f5247359b17c81))
* bump version to 0.2.1 ([5a2ecf4](https://github.com/fjpulidop/specrails-core/commit/5a2ecf44a2342af6d923775ebf93da31105aee55))
* bump version to 0.3.0 ([02c6839](https://github.com/fjpulidop/specrails-core/commit/02c6839ad91442cc210f24780ad8d64436bf9c1c))
* bump version to 0.3.1 ([40497f6](https://github.com/fjpulidop/specrails-core/commit/40497f6212670bb39ca829592606a154dc96f91a))
* bump version to 0.4.0 ([1bd2444](https://github.com/fjpulidop/specrails-core/commit/1bd24447d0ff724b8410415f5d027af01b4e1036))
* bump version to 0.4.1 ([272baed](https://github.com/fjpulidop/specrails-core/commit/272baed7fbc94cd39f255f6cb0ebe5b9fdde1c8b))
* bump version to 0.6.1 ([d73dfab](https://github.com/fjpulidop/specrails-core/commit/d73dfabc8849ebdbc98e7e63db69952c5af5207e))
* **deps:** bump actions/cache from 4.2.2 to 5.0.4 ([3473d51](https://github.com/fjpulidop/specrails-core/commit/3473d5114ec41e535c2859e36e4397c580bb7a09))
* **deps:** bump actions/checkout from 4.2.2 to 6.0.2 ([a7461cc](https://github.com/fjpulidop/specrails-core/commit/a7461cc00719b34faa1a14f0021fb427dc897d07))
* **deps:** bump actions/github-script from 7.0.1 to 8.0.0 ([d6f546a](https://github.com/fjpulidop/specrails-core/commit/d6f546ad856b77b1275ead96f734c37f7f20262d))
* **deps:** bump actions/setup-node from 4.4.0 to 6.3.0 ([8c1f3c6](https://github.com/fjpulidop/specrails-core/commit/8c1f3c6803dbd2067eacd3dd05c7021b3f1e8583))
* **deps:** bump peter-evans/repository-dispatch from 3.0.0 to 4.0.1 ([b2236dd](https://github.com/fjpulidop/specrails-core/commit/b2236ddaeecde69c37eae7801df14855e24bb7b4))
* extract web-manager to independent repo (fjpulidop/specrails-web-manager) ([ed19256](https://github.com/fjpulidop/specrails-core/commit/ed19256c8e77dd2603cfc0e0e4fe97721003cf49))
* **main:** release 1.0.0 ([3b78cdd](https://github.com/fjpulidop/specrails-core/commit/3b78cdd02c91c4c1109fccf56d1a4d2a91b1dbfb))
* **main:** release 1.0.1 ([fafb586](https://github.com/fjpulidop/specrails-core/commit/fafb586ed67ad330072a313d8017b90fc9d66114))
* **main:** release 1.1.0 ([#113](https://github.com/fjpulidop/specrails-core/issues/113)) ([2a35fe3](https://github.com/fjpulidop/specrails-core/commit/2a35fe374937b1f2d8137e68dfe32883aeb8d6b1))
* **main:** release 1.2.0 ([#114](https://github.com/fjpulidop/specrails-core/issues/114)) ([297e722](https://github.com/fjpulidop/specrails-core/commit/297e7228a278df4befe8734904062d3e76dc09f4))
* **main:** release 1.3.0 ([#116](https://github.com/fjpulidop/specrails-core/issues/116)) ([148ad06](https://github.com/fjpulidop/specrails-core/commit/148ad06e3a73c5f437633b4de3c196e669932e67))
* **main:** release 1.4.0 ([#121](https://github.com/fjpulidop/specrails-core/issues/121)) ([4a43175](https://github.com/fjpulidop/specrails-core/commit/4a431751c53fdda00326ffde2bf746a51576ce57))
* **main:** release 1.5.0 ([#125](https://github.com/fjpulidop/specrails-core/issues/125)) ([69335c4](https://github.com/fjpulidop/specrails-core/commit/69335c4f211675b775daf5b3b8c2f620051ce601))
* **main:** release 1.6.0 ([#127](https://github.com/fjpulidop/specrails-core/issues/127)) ([a4ddc30](https://github.com/fjpulidop/specrails-core/commit/a4ddc30e9a4f9826f44a0d7ed9876334abffa653))
* **main:** release 1.6.1 ([#130](https://github.com/fjpulidop/specrails-core/issues/130)) ([3ee0c20](https://github.com/fjpulidop/specrails-core/commit/3ee0c20d533d688ad43d82286fd7d9bd565011d5))
* **main:** release 1.7.0 ([d6837c7](https://github.com/fjpulidop/specrails-core/commit/d6837c7482dd988ba99c59b94c68f88aa37d0802))
* **main:** release 1.7.1 ([c277744](https://github.com/fjpulidop/specrails-core/commit/c277744b9a9ef61f5d229c31cb8922463ac5ef4c))
* **main:** release 1.7.1 ([c277744](https://github.com/fjpulidop/specrails-core/commit/c277744b9a9ef61f5d229c31cb8922463ac5ef4c))
* **main:** release 1.7.1 ([cf4ebf7](https://github.com/fjpulidop/specrails-core/commit/cf4ebf75995139c29584c08aa064654c9b2672ef))
* **main:** release 1.7.2 ([3324e78](https://github.com/fjpulidop/specrails-core/commit/3324e786ecfdb6807218a86d73b3fd1f71e83feb))
* **main:** release 1.7.3 ([7a8f699](https://github.com/fjpulidop/specrails-core/commit/7a8f69929642978bfc2def91955d80b188abf861))
* **main:** release 1.8.0 ([815f142](https://github.com/fjpulidop/specrails-core/commit/815f142d647a97437f66464d92da5045e3583f73))
* **main:** release 2.0.0 ([9f56376](https://github.com/fjpulidop/specrails-core/commit/9f56376eb63c14a5f68ac8f4d0a32aa7a6cb1318))
* **main:** release 2.1.0 ([#167](https://github.com/fjpulidop/specrails-core/issues/167)) ([b4c2537](https://github.com/fjpulidop/specrails-core/commit/b4c2537f1fc296f4aa238944a78eb1906efc9fa9))
* **main:** release 2.1.1 ([#169](https://github.com/fjpulidop/specrails-core/issues/169)) ([2979a6a](https://github.com/fjpulidop/specrails-core/commit/2979a6a9e4fc499b75a397e2c25c779651cb77d8))
* **main:** release 2.1.2 ([#172](https://github.com/fjpulidop/specrails-core/issues/172)) ([d90acea](https://github.com/fjpulidop/specrails-core/commit/d90aceafc1799ecf48348fa55e5cc6acc1cb0b8a))
* **main:** release 2.1.3 ([#174](https://github.com/fjpulidop/specrails-core/issues/174)) ([de5e412](https://github.com/fjpulidop/specrails-core/commit/de5e412265b5aab19c4ddf5d312f47a6bf49b4a0))
* **main:** release 3.0.0 ([#175](https://github.com/fjpulidop/specrails-core/issues/175)) ([d53ee14](https://github.com/fjpulidop/specrails-core/commit/d53ee1436f4a758531dbf9000c2f9471ada2c6c0))
* **main:** release 3.1.0 ([#178](https://github.com/fjpulidop/specrails-core/issues/178)) ([a6bd8c9](https://github.com/fjpulidop/specrails-core/commit/a6bd8c9c75f0a19d619a4f5753b65678fc0cd1cb))
* **main:** release 3.2.0 ([#186](https://github.com/fjpulidop/specrails-core/issues/186)) ([ac5dbc9](https://github.com/fjpulidop/specrails-core/commit/ac5dbc9133d768cc7e07644fbfa623793cb9ba6c))
* **main:** release 3.3.0 ([#189](https://github.com/fjpulidop/specrails-core/issues/189)) ([e39c4e9](https://github.com/fjpulidop/specrails-core/commit/e39c4e902819a1b13f4ec021db42e90b997a0c7f))
* **main:** release 3.3.1 ([#200](https://github.com/fjpulidop/specrails-core/issues/200)) ([9f2d40f](https://github.com/fjpulidop/specrails-core/commit/9f2d40f777e755865fbbc1eb0a590fcbd918f509))
* **main:** release 3.4.0 ([#204](https://github.com/fjpulidop/specrails-core/issues/204)) ([7ca490e](https://github.com/fjpulidop/specrails-core/commit/7ca490e8489fb09cc49a19cadd930585aab9970c))
* **main:** release 3.4.1 ([#206](https://github.com/fjpulidop/specrails-core/issues/206)) ([c469836](https://github.com/fjpulidop/specrails-core/commit/c4698366cccfb4c2a85aed7952cc203b42317dd9))
* **main:** release 3.4.2 ([#208](https://github.com/fjpulidop/specrails-core/issues/208)) ([38fadcf](https://github.com/fjpulidop/specrails-core/commit/38fadcf750dfcc700e5f58e46003dce27cde53bd))
* **main:** release 3.5.0 ([#210](https://github.com/fjpulidop/specrails-core/issues/210)) ([adbded7](https://github.com/fjpulidop/specrails-core/commit/adbded79cc8b82a475b14ffde84cea249b7991ff))
* **main:** release 3.5.1 ([#211](https://github.com/fjpulidop/specrails-core/issues/211)) ([96a8785](https://github.com/fjpulidop/specrails-core/commit/96a8785ba3b3ce862d2a44ba68e20e07dc82447e))
* **main:** release 3.5.2 ([#213](https://github.com/fjpulidop/specrails-core/issues/213)) ([a974645](https://github.com/fjpulidop/specrails-core/commit/a974645e6645c54d878fa5f7977fab3ab3fd714a))
* **main:** release 3.5.3 ([#215](https://github.com/fjpulidop/specrails-core/issues/215)) ([49bb0be](https://github.com/fjpulidop/specrails-core/commit/49bb0bea36a462b475ecff305865c1efbfc406cf))
* **main:** release 3.6.0 ([#217](https://github.com/fjpulidop/specrails-core/issues/217)) ([55fe834](https://github.com/fjpulidop/specrails-core/commit/55fe834070d2805ad1678fca718ce1709a0f05db))
* **main:** release 3.7.0 ([#219](https://github.com/fjpulidop/specrails-core/issues/219)) ([38bf3aa](https://github.com/fjpulidop/specrails-core/commit/38bf3aa41331828904633b9cb497ee9abcccfc0f))
* **main:** release 3.8.0 ([#221](https://github.com/fjpulidop/specrails-core/issues/221)) ([8cd214b](https://github.com/fjpulidop/specrails-core/commit/8cd214b074a8e3ad2aab8412546a5eebf097bd10))
* **main:** release 3.8.1 ([#223](https://github.com/fjpulidop/specrails-core/issues/223)) ([27154ef](https://github.com/fjpulidop/specrails-core/commit/27154efde448c3189f10e2f02f1be7dd601bccb5))
* **main:** release 3.8.2 ([#225](https://github.com/fjpulidop/specrails-core/issues/225)) ([ec94ea3](https://github.com/fjpulidop/specrails-core/commit/ec94ea384ce7a4dabd6e6342392adbf9b5931223))
* merge main into feat/spea-509-agent-dual-format to resolve conflicts ([4d19426](https://github.com/fjpulidop/specrails-core/commit/4d19426de4ca329d49d6d39f5ab85b089d76f47b))
* update agent memory and docs for web-manager v2 ([2f8b6cc](https://github.com/fjpulidop/specrails-core/commit/2f8b6cca2b9932aa92516b61a4db66e3e3bc4378))

## [3.8.2](https://github.com/fjpulidop/specrails-core/compare/v3.8.1...v3.8.2) (2026-04-12)


### Bug Fixes

* Quick tier .gitignore, conditional filtering, and explanations dir (SPEA-741) ([#224](https://github.com/fjpulidop/specrails-core/issues/224)) ([ad3bddf](https://github.com/fjpulidop/specrails-core/commit/ad3bddf361f56bcd75f8aad853090fbd8f8c8108))

## [3.8.1](https://github.com/fjpulidop/specrails-core/compare/v3.8.0...v3.8.1) (2026-04-11)


### Bug Fixes

* Quick install creates backlog config + fix propose-spec fallback (SPEA-750) ([#222](https://github.com/fjpulidop/specrails-core/issues/222)) ([aa5f7a1](https://github.com/fjpulidop/specrails-core/commit/aa5f7a12864f74252b82aaf7bde59fc8992addf7))

## [3.8.0](https://github.com/fjpulidop/specrails-core/compare/v3.7.0...v3.8.0) (2026-04-11)


### Features

* Quick tier direct install with VPC exclusions (SPEA-738, SPEA-741) ([#220](https://github.com/fjpulidop/specrails-core/issues/220)) ([4e463e4](https://github.com/fjpulidop/specrails-core/commit/4e463e47a7b560a22095b8dd1e7f485b9c590e8b))

## [3.7.0](https://github.com/fjpulidop/specrails-core/compare/v3.6.0...v3.7.0) (2026-04-11)


### Features

* TUI installer + /specrails:enrich command (SPEA-742, SPEA-743) ([#218](https://github.com/fjpulidop/specrails-core/issues/218)) ([9576c51](https://github.com/fjpulidop/specrails-core/commit/9576c5161831d3e381b230d22982e8108f277892))

## [3.6.0](https://github.com/fjpulidop/specrails-core/compare/v3.5.3...v3.6.0) (2026-04-11)


### Features

* add .specrails/agents.yaml config and specrails:reconfig command (SPEA-738) ([#216](https://github.com/fjpulidop/specrails-core/issues/216)) ([d96c3aa](https://github.com/fjpulidop/specrails-core/commit/d96c3aa07e2a656f04cb656487b52028d07f097d))

## [3.5.3](https://github.com/fjpulidop/specrails-core/compare/v3.5.2...v3.5.3) (2026-04-10)


### Bug Fixes

* relocate specrails metadata files to .specrails/ (SPEA-733) ([#214](https://github.com/fjpulidop/specrails-core/issues/214)) ([46d5c38](https://github.com/fjpulidop/specrails-core/commit/46d5c38b64cfdb7a50788866a00cd4200f6658a9))

## [3.5.2](https://github.com/fjpulidop/specrails-core/compare/v3.5.1...v3.5.2) (2026-04-02)


### Bug Fixes

* store local-tickets.json and backlog-config.json in .specrails/ instead of .claude/ ([#212](https://github.com/fjpulidop/specrails-core/issues/212)) ([f9409c2](https://github.com/fjpulidop/specrails-core/commit/f9409c2bc14da22e8c35be1818d76ade919db1f5))

## [3.5.1](https://github.com/fjpulidop/specrails-core/compare/v3.5.0...v3.5.1) (2026-03-31)


### Documentation

* update local-tickets storage path from .claude/ to .specrails/ (SPEA-723) ([cf1560b](https://github.com/fjpulidop/specrails-core/commit/cf1560b5e6e211999536e87159b0211b30bf8629))

## [3.5.0](https://github.com/fjpulidop/specrails-core/compare/v3.4.2...v3.5.0) (2026-03-28)


### Features

* rename product-backlog and update-product-driven-backlog commands ([#209](https://github.com/fjpulidop/specrails-core/issues/209)) ([b2a4968](https://github.com/fjpulidop/specrails-core/commit/b2a4968c0011f631d480f32e7897d2fdeff3e66d))
* rename product-backlog and update-product-driven-backlog commands (SPEA-719) ([b2a4968](https://github.com/fjpulidop/specrails-core/commit/b2a4968c0011f631d480f32e7897d2fdeff3e66d))

## [3.4.2](https://github.com/fjpulidop/specrails-core/compare/v3.4.1...v3.4.2) (2026-03-28)


### Bug Fixes

* plugin validation errors + namespace migration (SPEA-706) ([#207](https://github.com/fjpulidop/specrails-core/issues/207)) ([2e3d4d8](https://github.com/fjpulidop/specrails-core/commit/2e3d4d881be827567900c2327bf32caee5c2d96a))

## [3.4.1](https://github.com/fjpulidop/specrails-core/compare/v3.4.0...v3.4.1) (2026-03-28)


### Bug Fixes

* namespace /setup and /doctor as /specrails:setup and /specrails:doctor ([#205](https://github.com/fjpulidop/specrails-core/issues/205)) ([e30f057](https://github.com/fjpulidop/specrails-core/commit/e30f057b0d135eb2f6f4279d7f93332632a56315))

## [3.4.0](https://github.com/fjpulidop/specrails-core/compare/v3.3.1...v3.4.0) (2026-03-28)


### Features

* add sr Claude Code plugin package (SPEA-711) ([#202](https://github.com/fjpulidop/specrails-core/issues/202)) ([9ed6eaa](https://github.com/fjpulidop/specrails-core/commit/9ed6eaa37b60ff46689b20f5dd44ad6e1f7735fb))


### Documentation

* update for sr plugin + /sr:* namespace (SPEA-713) ([#201](https://github.com/fjpulidop/specrails-core/issues/201)) ([bfaf619](https://github.com/fjpulidop/specrails-core/commit/bfaf6191d423fac99a922bdebc46a25873725a75))

## [3.3.1](https://github.com/fjpulidop/specrails-core/compare/v3.3.0...v3.3.1) (2026-03-27)


### Bug Fixes

* configure release-please with config file and sync VERSION ([#197](https://github.com/fjpulidop/specrails-core/issues/197)) ([3d70bf1](https://github.com/fjpulidop/specrails-core/commit/3d70bf1fc06d4f4f80c9be5d148bf18b6afa742f))
* set include-component-in-tag to false for release-please ([#199](https://github.com/fjpulidop/specrails-core/issues/199)) ([49566eb](https://github.com/fjpulidop/specrails-core/commit/49566eb7b15f0eee37ed2f497cfc4e008ea4e5fb))


### Code Refactoring

* remove hub/dashboard-only openspec archives and specs ([#195](https://github.com/fjpulidop/specrails-core/issues/195)) ([eca985a](https://github.com/fjpulidop/specrails-core/commit/eca985a700f5fef67d2ca8e57bfa8e0b795ac3bb))
* remove sr:health-check skill template and references ([#193](https://github.com/fjpulidop/specrails-core/issues/193)) ([be7ca61](https://github.com/fjpulidop/specrails-core/commit/be7ca611bb4ca41563ebc36fe77c94d689aea3ae))
* remove web-manager template and hub integration artifacts ([#191](https://github.com/fjpulidop/specrails-core/issues/191)) ([0c6782c](https://github.com/fjpulidop/specrails-core/commit/0c6782c2d3c15242dd52e3e0bd1d83a4afccd2db))
* resolve unresolved stack placeholders and update gitignore (SPEA-709) ([#196](https://github.com/fjpulidop/specrails-core/issues/196)) ([354c20e](https://github.com/fjpulidop/specrails-core/commit/354c20e23a153df0eeafc685eed1eec0c964c4ea))


### Documentation

* consolidate getting-started guides and fix prerequisite contradictions ([#194](https://github.com/fjpulidop/specrails-core/issues/194)) ([a368bd8](https://github.com/fjpulidop/specrails-core/commit/a368bd8d11a5584af29d023261e7920decb04c30))
* fix documentation inconsistencies and stale content ([#192](https://github.com/fjpulidop/specrails-core/issues/192)) ([adaeb70](https://github.com/fjpulidop/specrails-core/commit/adaeb707b1744214a63fca349e40e76d88ac3169))
* remove hub and dashboard references from documentation ([#190](https://github.com/fjpulidop/specrails-core/issues/190)) ([fdcb046](https://github.com/fjpulidop/specrails-core/commit/fdcb046ae4ab4c7732e020d2f9361853b23dc1a8))

## [3.3.0](https://github.com/fjpulidop/specrails-core/compare/v3.2.0...v3.3.0) (2026-03-27)


### Features

* full wizard as /setup default, --lite for quick mode (SPEA-697/698) ([#188](https://github.com/fjpulidop/specrails-core/issues/188)) ([96a7e6c](https://github.com/fjpulidop/specrails-core/commit/96a7e6cd7884ec15d454e7f74998c752ad1f465e))

## [3.2.0](https://github.com/fjpulidop/specrails-core/compare/v3.1.0...v3.2.0) (2026-03-23)


### Features

* add local ticket management system (Phase 1.1-1.2) ([#183](https://github.com/fjpulidop/specrails-core/issues/183)) ([8fb4dce](https://github.com/fjpulidop/specrails-core/commit/8fb4dce4bc31d7622ac11f963431a99a02a256d2))
* add local ticket provider to command templates (Phase 1.4) ([#184](https://github.com/fjpulidop/specrails-core/issues/184)) ([73e3ef5](https://github.com/fjpulidop/specrails-core/commit/73e3ef536371d4c50a1c6e05f25ddd1d176c3c64))

## [3.1.0](https://github.com/fjpulidop/specrails-core/compare/v3.0.0...v3.1.0) (2026-03-22)


### Features

* add coverage tooling + expand test coverage ([#177](https://github.com/fjpulidop/specrails-core/issues/177)) ([1e0eab4](https://github.com/fjpulidop/specrails-core/commit/1e0eab4dbaef323b3435114df991c28106d6dca5))
* Codex skills installer + Agent Teams commands ([#176](https://github.com/fjpulidop/specrails-core/issues/176)) ([a4ef830](https://github.com/fjpulidop/specrails-core/commit/a4ef83003548acadf00b27f400dea04243f8c7bf))

## [3.0.0](https://github.com/fjpulidop/specrails-core/compare/v2.1.3...v3.0.0) (2026-03-22)


### ⚠ BREAKING CHANGES

* All commands renamed from /<name> to /specrails:<name>. All agent files renamed from <name>.md to sr-<name>.md. Existing installations are auto-migrated by update.sh.

### Features

* add --provider CLI flag to install.sh arg parser (SPEA-517) ([44dac30](https://github.com/fjpulidop/specrails-core/commit/44dac30b6bd5de7a3bfa94da3625f2246c659c1a))
* add --root-dir parameter to install.sh for monorepo support ([77cd24b](https://github.com/fjpulidop/specrails-core/commit/77cd24bdc805c884532c8e25b028ee0ed210a031))
* add --yes flag to install.sh for non-interactive mode ([29173cd](https://github.com/fjpulidop/specrails-core/commit/29173cdca11c9b02f0a91eb59efd7dd64ae4ff79))
* add /specrails:propose-feature command template for Feature Proposal Modal ([756ed30](https://github.com/fjpulidop/specrails-core/commit/756ed3061091bd532f8e7c6558cfa52fa5297ae9))
* add agent confidence scoring & validation framework ([#37](https://github.com/fjpulidop/specrails-core/issues/37)) ([b95f97f](https://github.com/fjpulidop/specrails-core/commit/b95f97fda91f8fedd4b9f75dcebe327023a73e23))
* add agent personality customization (backlog [#15](https://github.com/fjpulidop/specrails-core/issues/15)) ([#115](https://github.com/fjpulidop/specrails-core/issues/115)) ([f87e2dd](https://github.com/fjpulidop/specrails-core/commit/f87e2dd8520331e2b9662ae74f49a444386a7d0e))
* add agent post-mortem & failure learning loop ([#39](https://github.com/fjpulidop/specrails-core/issues/39)) ([e6c519a](https://github.com/fjpulidop/specrails-core/commit/e6c519a3e5e349293dfb7b7365b861269ff4e7e5))
* add agent workflow system and product-driven development setup ([98ab9f5](https://github.com/fjpulidop/specrails-core/commit/98ab9f520b9559ac059234e0d5a21ceb347d918d))
* add AI-powered in-context help system ([#45](https://github.com/fjpulidop/specrails-core/issues/45)) ([bd0a337](https://github.com/fjpulidop/specrails-core/commit/bd0a3373f4cf4e16aaed56a703d2351f41be1c18))
* add automated test writer agent (Phase 3c in implement pipeline) ([959b485](https://github.com/fjpulidop/specrails-core/commit/959b48530f9954940810654c8b98447bed5f5af3))
* add backlog sync conflict detection ([#41](https://github.com/fjpulidop/specrails-core/issues/41)) ([0bb1421](https://github.com/fjpulidop/specrails-core/commit/0bb14211c16a5e53e7497589c36b30cc99afcaff))
* add backwards compatibility impact analyzer ([#44](https://github.com/fjpulidop/specrails-core/issues/44)) ([13255d8](https://github.com/fjpulidop/specrails-core/commit/13255d8af4cc6ebe9d506d936d1d0e8ab754788f))
* add batch implementation orchestrator (/batch-implement) ([eb2a81b](https://github.com/fjpulidop/specrails-core/commit/eb2a81b0d757789f0e40f8e31a451dcd3a62b5d3))
* add column headers to RecentJobs table ([42c33de](https://github.com/fjpulidop/specrails-core/commit/42c33de52440c7ae6c6362786810157628e3a80f))
* add date range filter to RecentJobs ([6151321](https://github.com/fjpulidop/specrails-core/commit/6151321d2eb90d3871dd4accccef1e775ea2bbea))
* add doc-sync agent for automated documentation updates ([#7](https://github.com/fjpulidop/specrails-core/issues/7)) ([66f18ac](https://github.com/fjpulidop/specrails-core/commit/66f18ac0bdfd7603fe4dd545459816ad934493bb))
* add dual permissions config generation for Codex support (SPEA-508) ([7d32bcf](https://github.com/fjpulidop/specrails-core/commit/7d32bcff647abec7b1a5076f28b2439658ea5f6d))
* add dual-format agent generation for Codex compatibility (SPEA-509) ([7b398fd](https://github.com/fjpulidop/specrails-core/commit/7b398fd483d12e34362a678a03a877af9da754d3))
* add health-check dashboard command for quality monitoring ([#9](https://github.com/fjpulidop/specrails-core/issues/9)) ([4b1e846](https://github.com/fjpulidop/specrails-core/commit/4b1e8468d7edf89af569d149f0039319d13d7aa8))
* add JIRA integration for project labels and epic grouping ([ec054a4](https://github.com/fjpulidop/specrails-core/commit/ec054a4e5647c7536c3d43beb4755f8a734e5882))
* add job queueing with kill support to web-manager ([#59](https://github.com/fjpulidop/specrails-core/issues/59)) ([d5f735c](https://github.com/fjpulidop/specrails-core/commit/d5f735c4a772f6759d39e008d3ae13aade000834))
* add npm package distribution channel ([c26f11e](https://github.com/fjpulidop/specrails-core/commit/c26f11ef70117c3e7d763c9906298242c562f058))
* add provider detection and directory abstraction for Codex support (SPEA-506) ([a8a06f5](https://github.com/fjpulidop/specrails-core/commit/a8a06f502e4727ee5d7151cc49972f0076eae693))
* add refactor-recommender command for tech debt analysis ([#11](https://github.com/fjpulidop/specrails-core/issues/11)) ([48d5611](https://github.com/fjpulidop/specrails-core/commit/48d5611336fb447c39a3f444dadb9aadd766bf2e))
* add smart failure recovery and retry to implement pipeline ([a86dd6d](https://github.com/fjpulidop/specrails-core/commit/a86dd6d8108630418487ff1f70409696af890818))
* add smart feature ordering & dependency detection ([#38](https://github.com/fjpulidop/specrails-core/issues/38)) ([ada7d2c](https://github.com/fjpulidop/specrails-core/commit/ada7d2c6dc0ccd9d55e2137d7e361c2dd3ab4610))
* add smart merge conflict resolver for multi-feature pipelines ([a4c97ad](https://github.com/fjpulidop/specrails-core/commit/a4c97ad4c9a6086f634f45249e41286a02f194fa)), closes [#3](https://github.com/fjpulidop/specrails-core/issues/3)
* add specialized layer reviewers for frontend, backend, and security ([#40](https://github.com/fjpulidop/specrails-core/issues/40)) ([91ea217](https://github.com/fjpulidop/specrails-core/commit/91ea217fc2a0a9b1d71815cb3f83255ae917b908))
* add SQLite persistence and stream-json parsing to web-manager ([#57](https://github.com/fjpulidop/specrails-core/issues/57)) ([85a68b8](https://github.com/fjpulidop/specrails-core/commit/85a68b8332048d2e38e0b722a48cb76583ac4cd5))
* add sr- prefix namespace to all agents and sr: namespace to commands ([e86f0ed](https://github.com/fjpulidop/specrails-core/commit/e86f0ede6037a066a9259be50e846981dd8159e4))
* add srm CLI wrapper for terminal-to-web-manager bridge ([#58](https://github.com/fjpulidop/specrails-core/issues/58)) ([4e6dc58](https://github.com/fjpulidop/specrails-core/commit/4e6dc58652de8b05223ac93f48c9d4552e0c9113))
* add standalone /specrails:test command and test writer integration ([#166](https://github.com/fjpulidop/specrails-core/issues/166)) ([c315363](https://github.com/fjpulidop/specrails-core/commit/c315363aa39f11b5d9fc1d6b7ae3e123e7dcf301)), closes [#6](https://github.com/fjpulidop/specrails-core/issues/6)
* add status filter, job details, and clear jobs modal to RecentJobs ([f75f123](https://github.com/fjpulidop/specrails-core/commit/f75f123bd21b61f327da22c20bdd2028182dcc74))
* add versioning and update system for specrails installations ([b4a6a16](https://github.com/fjpulidop/specrails-core/commit/b4a6a16b496695ef71df2b04eec8e4a21c9938e6))
* add web manager MVP - Pipeline Monitor dashboard ([54b8e68](https://github.com/fjpulidop/specrails-core/commit/54b8e683057c076b05ae14d82aba7d0c04d884d3)), closes [#29](https://github.com/fjpulidop/specrails-core/issues/29)
* **agents:** add performance regression detector agent and CI workflow ([#133](https://github.com/fjpulidop/specrails-core/issues/133)) ([693d6ef](https://github.com/fjpulidop/specrails-core/commit/693d6efce2ab854063759db13fa234f9a6663fa5))
* **agents:** enhance sr-doc-sync with drift detection and severity ([56e9280](https://github.com/fjpulidop/specrails-core/commit/56e9280462bbf1afc64eff4fc8f1e2d063c24359))
* chat panel ([#79](https://github.com/fjpulidop/specrails-core/issues/79)) and analytics dashboard ([#80](https://github.com/fjpulidop/specrails-core/issues/80)) ([1a4bea5](https://github.com/fjpulidop/specrails-core/commit/1a4bea51c4b14d9bd9acb2b39ce1621cdf413c73))
* **commands:** add /specrails:memory-inspect agent memory inspector ([#119](https://github.com/fjpulidop/specrails-core/issues/119)) ([e81bc29](https://github.com/fjpulidop/specrails-core/commit/e81bc29b15b2698dc8aaaee1c94db9a4da755eb5))
* **commands:** add /specrails:opsx-diff change diff visualizer (backlog [#16](https://github.com/fjpulidop/specrails-core/issues/16)) ([#122](https://github.com/fjpulidop/specrails-core/issues/122)) ([5109726](https://github.com/fjpulidop/specrails-core/commit/5109726a81efc18b93fce3334f3d0f9e4bd4cd8f))
* **commands:** add /specrails:retry smart failure recovery ([#117](https://github.com/fjpulidop/specrails-core/issues/117)) ([2cf08d4](https://github.com/fjpulidop/specrails-core/commit/2cf08d4fcf8de7c27e4257ac040838af235b821d))
* **commands:** add /specrails:telemetry agent telemetry & cost tracking ([#123](https://github.com/fjpulidop/specrails-core/issues/123)) ([38eea04](https://github.com/fjpulidop/specrails-core/commit/38eea04dbb1d3ed5d5a5b13eb8819e9b96853d90))
* **commands:** add /specrails:vpc-drift VPC persona drift detection (backlog [#12](https://github.com/fjpulidop/specrails-core/issues/12)) ([#120](https://github.com/fjpulidop/specrails-core/issues/120)) ([49ac863](https://github.com/fjpulidop/specrails-core/commit/49ac863fbc88f7eab9a5fdff2942d1df85130b18))
* **commands:** add smart merge conflict resolver (backlog [#3](https://github.com/fjpulidop/specrails-core/issues/3)) ([#134](https://github.com/fjpulidop/specrails-core/issues/134)) ([562b237](https://github.com/fjpulidop/specrails-core/commit/562b23720a5d35f703effb830ddbdc22590fda6e))
* **commands:** add VPC context-aware scoring to refactor-recommender ([5c6fbfa](https://github.com/fjpulidop/specrails-core/commit/5c6fbfa1a2521dd64b191dbdb815b25bc3b1d3b7))
* **commands:** add VPC context-aware scoring to refactor-recommender ([#135](https://github.com/fjpulidop/specrails-core/issues/135)) ([ad0c195](https://github.com/fjpulidop/specrails-core/commit/ad0c1953059309906d76125f5bef615a54cc5e1c))
* **commands:** extend /specrails:health-check with static code analysis ([#109](https://github.com/fjpulidop/specrails-core/issues/109)) ([3ab3fde](https://github.com/fjpulidop/specrails-core/commit/3ab3fdee48f97e07a9005bab96116c5536257a60))
* complete UI/UX redesign of web-manager with Tailwind + shadcn/ui ([#69](https://github.com/fjpulidop/specrails-core/issues/69)) ([2993e8b](https://github.com/fjpulidop/specrails-core/commit/2993e8bedaacd4d0b1794b0c8d33f88b2aecd4b4))
* dynamic pipeline phases per command and fix log streaming ([bc1ef91](https://github.com/fjpulidop/specrails-core/commit/bc1ef912ab2470661127d65fd975e39df46842ea))
* implement security reviewer agent, dry-run mode, and OSS maintainer persona ([2a17c68](https://github.com/fjpulidop/specrails-core/commit/2a17c6811d8779a140057ab56ea5acfc56bf8805))
* integrate web manager notifications into implement pipeline ([a64e7c2](https://github.com/fjpulidop/specrails-core/commit/a64e7c2aeb1b7ef9cb39bc8a5b8511847e91fe60))
* migrate /specrails:* commands to Skills format for Codex compatibility (SPEA-507) ([c080b31](https://github.com/fjpulidop/specrails-core/commit/c080b310c1934316577406028fc5067ddb141944))
* **onboarding:** specrails-core Onboarding v1 (RFC-001) ([e08dda5](https://github.com/fjpulidop/specrails-core/commit/e08dda520a23060a8af89bd2047661cd1f9b1b95))
* **product:** formalize OSS Maintainer persona Kai (backlog [#13](https://github.com/fjpulidop/specrails-core/issues/13)) ([#124](https://github.com/fjpulidop/specrails-core/issues/124)) ([f3d58e1](https://github.com/fjpulidop/specrails-core/commit/f3d58e1071307b200178d59940543bebfcfc47fb))
* rename package to specrails-core, add CI/CD release pipeline ([def4013](https://github.com/fjpulidop/specrails-core/commit/def40135e58b2ae52d47109faff228081b4ec77f))
* **setup:** extend /setup --update to check command template checksums ([#126](https://github.com/fjpulidop/specrails-core/issues/126)) ([55c9743](https://github.com/fjpulidop/specrails-core/commit/55c97439ad9b250abcf0bd2bd945a60b33759969))
* sync dynamic pipeline + markdown log viewer to templates ([12cc945](https://github.com/fjpulidop/specrails-core/commit/12cc9455b3e42ff8f5863c2b53dbd0b4e0f41a89))
* upgrade integration-contract to v2.0 for dual-CLI support (SPEA-510) ([f92168d](https://github.com/fjpulidop/specrails-core/commit/f92168d9bbc289a2e5df94df499019e147d5b7f1))
* **web-manager:** add zombie job detection and auto-termination ([#128](https://github.com/fjpulidop/specrails-core/issues/128)) ([0f8c718](https://github.com/fjpulidop/specrails-core/commit/0f8c71876d4e191eb2c9cbbfc67c73de0eb9a462))
* wire sr-security-reviewer into /setup command ([3bdc229](https://github.com/fjpulidop/specrails-core/commit/3bdc229a8aa8306451ec0ca918943c37b5777300))
* wire sr-test-writer into /setup command ([dcb82ec](https://github.com/fjpulidop/specrails-core/commit/dcb82ec25f3d93b1e578d0963339af405d71e717))


### Bug Fixes

* add border-radius to glass-card utility ([5b7deb3](https://github.com/fjpulidop/specrails-core/commit/5b7deb398ba424d5ac67a6400cfe468559ca28c1))
* add card background and border-radius to RecentJobs ([7213288](https://github.com/fjpulidop/specrails-core/commit/72132883ca61ea118308e1d128d661df5a3c3312))
* add gap-check logic to /setup for idempotent re-runs (SPEA-472) ([3bdc7c2](https://github.com/fjpulidop/specrails-core/commit/3bdc7c25bbff2db8b508dacfb69239fd69f7613e))
* add missing -e flag to echo in installer prompt ([#35](https://github.com/fjpulidop/specrails-core/issues/35)) ([68c3e1b](https://github.com/fjpulidop/specrails-core/commit/68c3e1b70bc26e6337d612710be38f42bea2d010))
* add missing deps to web-manager template causing broken styles ([5ca88d0](https://github.com/fjpulidop/specrails-core/commit/5ca88d0d8d8a25b7864f8b9b8ecaec0cd5a09906))
* add missing Dracula color variables and utility classes to globals.css ([2e8f745](https://github.com/fjpulidop/specrails-core/commit/2e8f745840965742e98e364f4ba74a625621bb39))
* add propose-spec command to setup installation flow ([e34ac4b](https://github.com/fjpulidop/specrails-core/commit/e34ac4b0ee25c49ffdc10148878d9afe40eb1f89))
* adjust collapsed chat icon to pt-6 ([a186f59](https://github.com/fjpulidop/specrails-core/commit/a186f59c9f9d08372a77353fbd83cef55d7a92c4))
* align collapsed chat icon to top with breathing room ([517026c](https://github.com/fjpulidop/specrails-core/commit/517026c8e5bc3ad0fe4f1f97456010158a0d842d))
* align collapsed chat icon with page content header height ([a7dae7d](https://github.com/fjpulidop/specrails-core/commit/a7dae7db0d8e0f9ece1f9195aaa91859650353c5))
* auto-close GitHub issues when implement pipeline ships ([68ffd11](https://github.com/fjpulidop/specrails-core/commit/68ffd11a567b5eb2599a69381db5df0fb8583b59))
* cache dashboard data at module level to prevent flicker on navigation ([6fb4faa](https://github.com/fjpulidop/specrails-core/commit/6fb4faa8fb26367b94d2664b018285b027a4d45c))
* change default ports to 4200 (server) and 4201 (client) ([fb3a83f](https://github.com/fjpulidop/specrails-core/commit/fb3a83fc6306aa78fcfa666502a373a23d1fde55))
* **ci:** remove non-existent test-doctor.sh from test runner ([d84f6bf](https://github.com/fjpulidop/specrails-core/commit/d84f6bf85b1bb5fa132d528857f2049831ddaf60))
* **ci:** run actual test suite instead of suppressing all errors ([bc20972](https://github.com/fjpulidop/specrails-core/commit/bc20972f95c267b578ab16c42086b2e69313e766))
* clean up setup-templates after update when no /setup re-run needed ([e605027](https://github.com/fjpulidop/specrails-core/commit/e60502710602a77a432bcea8105ea1c3e2c9409d))
* **cli:** replace execSync with spawnSync to eliminate command injection ([32631d9](https://github.com/fjpulidop/specrails-core/commit/32631d98b19b17d8a4b91153a416a57d7fc673e6))
* **core:** detect OAuth sessions in auth check (Claude Pro/Max users) ([be10d18](https://github.com/fjpulidop/specrails-core/commit/be10d18ae89b9de1d62906ccd49339b846b124b1))
* detect when update.sh runs from specrails source repo ([acc6d3e](https://github.com/fjpulidop/specrails-core/commit/acc6d3efdb8d479f6121312632d14f88ac4a8841))
* **docs:** remove DeckDex-contaminated documentation files ([#129](https://github.com/fjpulidop/specrails-core/issues/129)) ([0785f05](https://github.com/fjpulidop/specrails-core/commit/0785f05ae6386f2c2e2b2ce832a8217a3458cf08))
* **docs:** remove DeckDex-contaminated documentation files ([#131](https://github.com/fjpulidop/specrails-core/issues/131)) ([69aa4e9](https://github.com/fjpulidop/specrails-core/commit/69aa4e902532c5dbbd52d22de103fa17eea10ab5))
* expose phasesForCommand as public method on QueueManager ([b573964](https://github.com/fjpulidop/specrails-core/commit/b5739649c69981f87f955fe5819f928836f7956b))
* ImplementWizard always uses /specrails:implement, never batch-implement ([3fc1626](https://github.com/fjpulidop/specrails-core/commit/3fc1626f0d13e4f4f1bdf6d123ff0192baa05774))
* ImplementWizard sends single command with all issues instead of one per issue ([9e7a701](https://github.com/fjpulidop/specrails-core/commit/9e7a701b590ff3223c514a3265412a5255886798))
* ImplementWizard uses /specrails:batch-implement when multiple issues selected ([61d6154](https://github.com/fjpulidop/specrails-core/commit/61d6154346c3ef3002ce872bb58dd978a3c458f2))
* install Codex commands as Agent Skills ([#173](https://github.com/fjpulidop/specrails-core/issues/173)) ([0ae617c](https://github.com/fjpulidop/specrails-core/commit/0ae617c7b45c1f1239898386d43db2c0b97ceeaf))
* JobDetailPage uses shared WS_URL and stable useCallback for live logs ([ef53ddd](https://github.com/fjpulidop/specrails-core/commit/ef53ddd353effd83732119c4f4c2f70be24d5ede))
* LogViewer only renders log and result events to prevent duplicates ([9dda2d4](https://github.com/fjpulidop/specrails-core/commit/9dda2d41b377709fcd70b832d82b872a29c8fa53))
* lower collapsed chat icon padding to pt-8 ([44fb60d](https://github.com/fjpulidop/specrails-core/commit/44fb60df7a8ea45511839e4521f2fc226cc61841))
* make do_core and do_web_manager selective updates ([56f185c](https://github.com/fjpulidop/specrails-core/commit/56f185cdef7759bb1fec9e5881b23081214755ae))
* make job rows clickable instead of showing a View button ([eca7239](https://github.com/fjpulidop/specrails-core/commit/eca72396bbc162d230ce3b8dcd4c2a6e099fb85b))
* move propose-feature.md to templates/commands/specrails/ ([fa78822](https://github.com/fjpulidop/specrails-core/commit/fa78822de6a9e06fe09ec67345745f01ced5454d))
* navbar tooltips render above chat panel with z-50 ([40c64ff](https://github.com/fjpulidop/specrails-core/commit/40c64ffbda754084b5d483332c1d72f2951d14f2))
* pass command as single -p argument to claude CLI ([4a36d87](https://github.com/fjpulidop/specrails-core/commit/4a36d870e5e6b59aea76dc3030697d6137e09bc4))
* persist display text from structured events as log entries in DB ([eaa8770](https://github.com/fjpulidop/specrails-core/commit/eaa87702a0204f21a716508e221944434bdf6296))
* prompt for target repo when installer runs from specrails source ([#33](https://github.com/fjpulidop/specrails-core/issues/33)) ([165390e](https://github.com/fjpulidop/specrails-core/commit/165390ed7d26ddcb80ec1b8e41415575fcf3af29))
* pull --rebase before push in Sync VERSION step (SPEA-438) ([b4408ed](https://github.com/fjpulidop/specrails-core/commit/b4408edb688344a2cf75936b1de3006def7a7b63))
* remove Active Job section from DashboardPage home ([b06192b](https://github.com/fjpulidop/specrails-core/commit/b06192bbe5ffdd5ad20e6521631edd9ebb7d98db))
* remove duplicate log entries by only using 'log' messages for live streaming ([1976680](https://github.com/fjpulidop/specrails-core/commit/19766809a0bb3b1545ce114febe229a776d93638))
* remove local keyword outside functions and add test suite ([9294a42](https://github.com/fjpulidop/specrails-core/commit/9294a42a51c61a1d12f3746db211b7fad1ebfa90))
* remove npm ci from workflows — package has no dependencies ([32b65e4](https://github.com/fjpulidop/specrails-core/commit/32b65e47bece78c6870ad806db7f787b5cdb7a90))
* remove unused destructured vars from DashboardPage after ActiveJob removal ([140ed17](https://github.com/fjpulidop/specrails-core/commit/140ed171e1dfc44fe1adea1d27d37ddd469edd44))
* replace generic Activity icon with Dracula-styled specrails wordmark ([9046d19](https://github.com/fjpulidop/specrails-core/commit/9046d196d4e645903da739d1cb0b09ce379ef720))
* replace generic dark theme with authentic Dracula colors ([acc6cd8](https://github.com/fjpulidop/specrails-core/commit/acc6cd8d7d7660d8009adabceda9f6c3170eb4c6))
* replace specrails.dev link with Docs button pointing to /docs ([f3dfc38](https://github.com/fjpulidop/specrails-core/commit/f3dfc38be19c5fe913557b996675defa999a0eaa))
* replace ugly rotated CHAT text with centered Dracula-styled icon ([da29d54](https://github.com/fjpulidop/specrails-core/commit/da29d54362f332ff05245ef5e7f6b5b8626473d4))
* resolve slash commands by reading skill markdown and substituting \$ARGUMENTS ([17ab964](https://github.com/fjpulidop/specrails-core/commit/17ab96475098823b8ef7ed980763307a91ce0b7f))
* route /jobs/:id to JobDetailPage instead of DashboardPage ([6fec149](https://github.com/fjpulidop/specrails-core/commit/6fec149aa2e06d68916797042aa74175818033f9))
* **security:** replace execSync+string-concat with spawnSync+argv array (HIGH-01) ([01e7b44](https://github.com/fjpulidop/specrails-core/commit/01e7b44391c31d01c0d7e007fb38fc4e5f3f7707))
* setup wizard missing 5 commands from selection and generation ([176c8ad](https://github.com/fjpulidop/specrails-core/commit/176c8ad769fb9a5a5f3d364c7793c84a9709382e))
* stop closing issues at PR creation, rely on Closes #N on merge ([d945060](https://github.com/fjpulidop/specrails-core/commit/d945060fa055aa3d94d0d2c472c5c3fcad07e187))
* support Codex OAuth login in installer auth check ([#171](https://github.com/fjpulidop/specrails-core/issues/171)) ([dd286d2](https://github.com/fjpulidop/specrails-core/commit/dd286d238bcf5d76f4bd761de2402363f01dace1))
* support curl-pipe installation by detecting BASH_SOURCE absence ([3471f09](https://github.com/fjpulidop/specrails-core/commit/3471f09bf9538e6037dad6c5ad70ed3290bb9eed))
* suppress raw JSON noise from user/system events in log viewer ([409c315](https://github.com/fjpulidop/specrails-core/commit/409c31545893f3df403bcd8eb0494d16adf97d71))
* sync VERSION to 2.1.0 and move version tracking to release-please ([#168](https://github.com/fjpulidop/specrails-core/issues/168)) ([b26c9f0](https://github.com/fjpulidop/specrails-core/commit/b26c9f0c8247d519918a74b443679dca4576b679))
* **tests:** bypass Claude CLI/API key prereqs in install.sh test suite ([4d6bdb6](https://github.com/fjpulidop/specrails-core/commit/4d6bdb6a82a2c2a25c0735d9d5bf98694f8eb900))
* **tests:** replace ((X++)) with POSIX-safe arithmetic to fix CI ([c43c28c](https://github.com/fjpulidop/specrails-core/commit/c43c28c6283c5e5b6d8ec3e245eb289e1814e947))
* toast uses glass-card style instead of Sonner's default black background ([0d85c4a](https://github.com/fjpulidop/specrails-core/commit/0d85c4ab3413ad979b62f474b3d70e8efedb897b))
* update README and CLAUDE.md for specrails-core rename ([a3b21b1](https://github.com/fjpulidop/specrails-core/commit/a3b21b1bafcb653414195aab315a9ccde0198561))
* update remaining unprefixed /implement and /why refs in templates ([6495d4e](https://github.com/fjpulidop/specrails-core/commit/6495d4ecb2c67a439eba2e1292c94a647d8918ad))
* update.sh prompts/skills not tracked in manifest causing false "changed" reports ([24cdeff](https://github.com/fjpulidop/specrails-core/commit/24cdeff08d4a951150b5bf0c7f4a994d2327864d))
* update.sh skipped web-manager sync due to early version check exit ([c7854ac](https://github.com/fjpulidop/specrails-core/commit/c7854ac2c76fa6ed7ff26e370f21f919e8e17727))
* use content-aware checksums instead of version-only comparison ([f0c7826](https://github.com/fjpulidop/specrails-core/commit/f0c7826765598b465cf06995661f7dd95e55c146))
* use harmonious Dracula colors for status pie chart ([d67f616](https://github.com/fjpulidop/specrails-core/commit/d67f6163da307b0924703213c31dc8d6e2d9dd2d))
* use purple/pink/orange for DailyThroughput bar chart ([e4fb50b](https://github.com/fjpulidop/specrails-core/commit/e4fb50b6be5bacd1cc1830d177646cffecbb286f))
* use SharedWebSocket in JobDetailPage to prevent duplicate logs ([c2a8ff2](https://github.com/fjpulidop/specrails-core/commit/c2a8ff23bfbaf10d124e20b7d5ecb3446279eb0d))
* web-manager build script path and PostCSS parent conflict ([bba6a38](https://github.com/fjpulidop/specrails-core/commit/bba6a38e286a2f9ef9add6410f03485a7bba3295))
* widen RecentJobs column headers to prevent text overlap ([8d1b959](https://github.com/fjpulidop/specrails-core/commit/8d1b959ee0da0092b172c7ad7807ed4c27af6742))

## [2.1.3](https://github.com/fjpulidop/specrails-core/compare/v2.1.2...v2.1.3) (2026-03-22)


### Bug Fixes

* install Codex commands as Agent Skills ([#173](https://github.com/fjpulidop/specrails-core/issues/173)) ([0ae617c](https://github.com/fjpulidop/specrails-core/commit/0ae617c7b45c1f1239898386d43db2c0b97ceeaf))

## [2.1.2](https://github.com/fjpulidop/specrails-core/compare/v2.1.1...v2.1.2) (2026-03-21)


### Bug Fixes

* support Codex OAuth login in installer auth check ([#171](https://github.com/fjpulidop/specrails-core/issues/171)) ([dd286d2](https://github.com/fjpulidop/specrails-core/commit/dd286d238bcf5d76f4bd761de2402363f01dace1))

## [2.1.1](https://github.com/fjpulidop/specrails-core/compare/v2.1.0...v2.1.1) (2026-03-21)


### Bug Fixes

* sync VERSION to 2.1.0 and move version tracking to release-please ([#168](https://github.com/fjpulidop/specrails-core/issues/168)) ([b26c9f0](https://github.com/fjpulidop/specrails-core/commit/b26c9f0c8247d519918a74b443679dca4576b679))

## [2.1.0](https://github.com/fjpulidop/specrails-core/compare/v2.0.0...v2.1.0) (2026-03-21)


### Features

* add standalone /specrails:test command and test writer integration ([#166](https://github.com/fjpulidop/specrails-core/issues/166)) ([c315363](https://github.com/fjpulidop/specrails-core/commit/c315363aa39f11b5d9fc1d6b7ae3e123e7dcf301)), closes [#6](https://github.com/fjpulidop/specrails-core/issues/6)

## [2.0.0](https://github.com/fjpulidop/specrails-core/compare/v1.8.0...v2.0.0) (2026-03-21)


### ⚠ BREAKING CHANGES

* All commands renamed from /<name> to /specrails:<name>. All agent files renamed from <name>.md to sr-<name>.md. Existing installations are auto-migrated by update.sh.

### Features

* add --provider CLI flag to install.sh arg parser (SPEA-517) ([44dac30](https://github.com/fjpulidop/specrails-core/commit/44dac30b6bd5de7a3bfa94da3625f2246c659c1a))
* add --root-dir parameter to install.sh for monorepo support ([77cd24b](https://github.com/fjpulidop/specrails-core/commit/77cd24bdc805c884532c8e25b028ee0ed210a031))
* add --yes flag to install.sh for non-interactive mode ([29173cd](https://github.com/fjpulidop/specrails-core/commit/29173cdca11c9b02f0a91eb59efd7dd64ae4ff79))
* add /specrails:propose-feature command template for Feature Proposal Modal ([756ed30](https://github.com/fjpulidop/specrails-core/commit/756ed3061091bd532f8e7c6558cfa52fa5297ae9))
* add agent confidence scoring & validation framework ([#37](https://github.com/fjpulidop/specrails-core/issues/37)) ([b95f97f](https://github.com/fjpulidop/specrails-core/commit/b95f97fda91f8fedd4b9f75dcebe327023a73e23))
* add agent personality customization (backlog [#15](https://github.com/fjpulidop/specrails-core/issues/15)) ([#115](https://github.com/fjpulidop/specrails-core/issues/115)) ([f87e2dd](https://github.com/fjpulidop/specrails-core/commit/f87e2dd8520331e2b9662ae74f49a444386a7d0e))
* add agent post-mortem & failure learning loop ([#39](https://github.com/fjpulidop/specrails-core/issues/39)) ([e6c519a](https://github.com/fjpulidop/specrails-core/commit/e6c519a3e5e349293dfb7b7365b861269ff4e7e5))
* add agent workflow system and product-driven development setup ([98ab9f5](https://github.com/fjpulidop/specrails-core/commit/98ab9f520b9559ac059234e0d5a21ceb347d918d))
* add AI-powered in-context help system ([#45](https://github.com/fjpulidop/specrails-core/issues/45)) ([bd0a337](https://github.com/fjpulidop/specrails-core/commit/bd0a3373f4cf4e16aaed56a703d2351f41be1c18))
* add automated test writer agent (Phase 3c in implement pipeline) ([959b485](https://github.com/fjpulidop/specrails-core/commit/959b48530f9954940810654c8b98447bed5f5af3))
* add backlog sync conflict detection ([#41](https://github.com/fjpulidop/specrails-core/issues/41)) ([0bb1421](https://github.com/fjpulidop/specrails-core/commit/0bb14211c16a5e53e7497589c36b30cc99afcaff))
* add backwards compatibility impact analyzer ([#44](https://github.com/fjpulidop/specrails-core/issues/44)) ([13255d8](https://github.com/fjpulidop/specrails-core/commit/13255d8af4cc6ebe9d506d936d1d0e8ab754788f))
* add batch implementation orchestrator (/batch-implement) ([eb2a81b](https://github.com/fjpulidop/specrails-core/commit/eb2a81b0d757789f0e40f8e31a451dcd3a62b5d3))
* add column headers to RecentJobs table ([42c33de](https://github.com/fjpulidop/specrails-core/commit/42c33de52440c7ae6c6362786810157628e3a80f))
* add date range filter to RecentJobs ([6151321](https://github.com/fjpulidop/specrails-core/commit/6151321d2eb90d3871dd4accccef1e775ea2bbea))
* add doc-sync agent for automated documentation updates ([#7](https://github.com/fjpulidop/specrails-core/issues/7)) ([66f18ac](https://github.com/fjpulidop/specrails-core/commit/66f18ac0bdfd7603fe4dd545459816ad934493bb))
* add dual permissions config generation for Codex support (SPEA-508) ([7d32bcf](https://github.com/fjpulidop/specrails-core/commit/7d32bcff647abec7b1a5076f28b2439658ea5f6d))
* add dual-format agent generation for Codex compatibility (SPEA-509) ([7b398fd](https://github.com/fjpulidop/specrails-core/commit/7b398fd483d12e34362a678a03a877af9da754d3))
* add health-check dashboard command for quality monitoring ([#9](https://github.com/fjpulidop/specrails-core/issues/9)) ([4b1e846](https://github.com/fjpulidop/specrails-core/commit/4b1e8468d7edf89af569d149f0039319d13d7aa8))
* add JIRA integration for project labels and epic grouping ([ec054a4](https://github.com/fjpulidop/specrails-core/commit/ec054a4e5647c7536c3d43beb4755f8a734e5882))
* add job queueing with kill support to web-manager ([#59](https://github.com/fjpulidop/specrails-core/issues/59)) ([d5f735c](https://github.com/fjpulidop/specrails-core/commit/d5f735c4a772f6759d39e008d3ae13aade000834))
* add npm package distribution channel ([c26f11e](https://github.com/fjpulidop/specrails-core/commit/c26f11ef70117c3e7d763c9906298242c562f058))
* add provider detection and directory abstraction for Codex support (SPEA-506) ([a8a06f5](https://github.com/fjpulidop/specrails-core/commit/a8a06f502e4727ee5d7151cc49972f0076eae693))
* add refactor-recommender command for tech debt analysis ([#11](https://github.com/fjpulidop/specrails-core/issues/11)) ([48d5611](https://github.com/fjpulidop/specrails-core/commit/48d5611336fb447c39a3f444dadb9aadd766bf2e))
* add smart failure recovery and retry to implement pipeline ([a86dd6d](https://github.com/fjpulidop/specrails-core/commit/a86dd6d8108630418487ff1f70409696af890818))
* add smart feature ordering & dependency detection ([#38](https://github.com/fjpulidop/specrails-core/issues/38)) ([ada7d2c](https://github.com/fjpulidop/specrails-core/commit/ada7d2c6dc0ccd9d55e2137d7e361c2dd3ab4610))
* add smart merge conflict resolver for multi-feature pipelines ([a4c97ad](https://github.com/fjpulidop/specrails-core/commit/a4c97ad4c9a6086f634f45249e41286a02f194fa)), closes [#3](https://github.com/fjpulidop/specrails-core/issues/3)
* add specialized layer reviewers for frontend, backend, and security ([#40](https://github.com/fjpulidop/specrails-core/issues/40)) ([91ea217](https://github.com/fjpulidop/specrails-core/commit/91ea217fc2a0a9b1d71815cb3f83255ae917b908))
* add SQLite persistence and stream-json parsing to web-manager ([#57](https://github.com/fjpulidop/specrails-core/issues/57)) ([85a68b8](https://github.com/fjpulidop/specrails-core/commit/85a68b8332048d2e38e0b722a48cb76583ac4cd5))
* add sr- prefix namespace to all agents and sr: namespace to commands ([e86f0ed](https://github.com/fjpulidop/specrails-core/commit/e86f0ede6037a066a9259be50e846981dd8159e4))
* add srm CLI wrapper for terminal-to-web-manager bridge ([#58](https://github.com/fjpulidop/specrails-core/issues/58)) ([4e6dc58](https://github.com/fjpulidop/specrails-core/commit/4e6dc58652de8b05223ac93f48c9d4552e0c9113))
* add status filter, job details, and clear jobs modal to RecentJobs ([f75f123](https://github.com/fjpulidop/specrails-core/commit/f75f123bd21b61f327da22c20bdd2028182dcc74))
* add versioning and update system for specrails installations ([b4a6a16](https://github.com/fjpulidop/specrails-core/commit/b4a6a16b496695ef71df2b04eec8e4a21c9938e6))
* add web manager MVP - Pipeline Monitor dashboard ([54b8e68](https://github.com/fjpulidop/specrails-core/commit/54b8e683057c076b05ae14d82aba7d0c04d884d3)), closes [#29](https://github.com/fjpulidop/specrails-core/issues/29)
* **agents:** add performance regression detector agent and CI workflow ([#133](https://github.com/fjpulidop/specrails-core/issues/133)) ([693d6ef](https://github.com/fjpulidop/specrails-core/commit/693d6efce2ab854063759db13fa234f9a6663fa5))
* **agents:** enhance sr-doc-sync with drift detection and severity ([56e9280](https://github.com/fjpulidop/specrails-core/commit/56e9280462bbf1afc64eff4fc8f1e2d063c24359))
* chat panel ([#79](https://github.com/fjpulidop/specrails-core/issues/79)) and analytics dashboard ([#80](https://github.com/fjpulidop/specrails-core/issues/80)) ([1a4bea5](https://github.com/fjpulidop/specrails-core/commit/1a4bea51c4b14d9bd9acb2b39ce1621cdf413c73))
* **commands:** add /specrails:memory-inspect agent memory inspector ([#119](https://github.com/fjpulidop/specrails-core/issues/119)) ([e81bc29](https://github.com/fjpulidop/specrails-core/commit/e81bc29b15b2698dc8aaaee1c94db9a4da755eb5))
* **commands:** add /specrails:opsx-diff change diff visualizer (backlog [#16](https://github.com/fjpulidop/specrails-core/issues/16)) ([#122](https://github.com/fjpulidop/specrails-core/issues/122)) ([5109726](https://github.com/fjpulidop/specrails-core/commit/5109726a81efc18b93fce3334f3d0f9e4bd4cd8f))
* **commands:** add /specrails:retry smart failure recovery ([#117](https://github.com/fjpulidop/specrails-core/issues/117)) ([2cf08d4](https://github.com/fjpulidop/specrails-core/commit/2cf08d4fcf8de7c27e4257ac040838af235b821d))
* **commands:** add /specrails:telemetry agent telemetry & cost tracking ([#123](https://github.com/fjpulidop/specrails-core/issues/123)) ([38eea04](https://github.com/fjpulidop/specrails-core/commit/38eea04dbb1d3ed5d5a5b13eb8819e9b96853d90))
* **commands:** add /specrails:vpc-drift VPC persona drift detection (backlog [#12](https://github.com/fjpulidop/specrails-core/issues/12)) ([#120](https://github.com/fjpulidop/specrails-core/issues/120)) ([49ac863](https://github.com/fjpulidop/specrails-core/commit/49ac863fbc88f7eab9a5fdff2942d1df85130b18))
* **commands:** add smart merge conflict resolver (backlog [#3](https://github.com/fjpulidop/specrails-core/issues/3)) ([#134](https://github.com/fjpulidop/specrails-core/issues/134)) ([562b237](https://github.com/fjpulidop/specrails-core/commit/562b23720a5d35f703effb830ddbdc22590fda6e))
* **commands:** add VPC context-aware scoring to refactor-recommender ([5c6fbfa](https://github.com/fjpulidop/specrails-core/commit/5c6fbfa1a2521dd64b191dbdb815b25bc3b1d3b7))
* **commands:** add VPC context-aware scoring to refactor-recommender ([#135](https://github.com/fjpulidop/specrails-core/issues/135)) ([ad0c195](https://github.com/fjpulidop/specrails-core/commit/ad0c1953059309906d76125f5bef615a54cc5e1c))
* **commands:** extend /specrails:health-check with static code analysis ([#109](https://github.com/fjpulidop/specrails-core/issues/109)) ([3ab3fde](https://github.com/fjpulidop/specrails-core/commit/3ab3fdee48f97e07a9005bab96116c5536257a60))
* complete UI/UX redesign of web-manager with Tailwind + shadcn/ui ([#69](https://github.com/fjpulidop/specrails-core/issues/69)) ([2993e8b](https://github.com/fjpulidop/specrails-core/commit/2993e8bedaacd4d0b1794b0c8d33f88b2aecd4b4))
* dynamic pipeline phases per command and fix log streaming ([bc1ef91](https://github.com/fjpulidop/specrails-core/commit/bc1ef912ab2470661127d65fd975e39df46842ea))
* implement security reviewer agent, dry-run mode, and OSS maintainer persona ([2a17c68](https://github.com/fjpulidop/specrails-core/commit/2a17c6811d8779a140057ab56ea5acfc56bf8805))
* integrate web manager notifications into implement pipeline ([a64e7c2](https://github.com/fjpulidop/specrails-core/commit/a64e7c2aeb1b7ef9cb39bc8a5b8511847e91fe60))
* migrate /specrails:* commands to Skills format for Codex compatibility (SPEA-507) ([c080b31](https://github.com/fjpulidop/specrails-core/commit/c080b310c1934316577406028fc5067ddb141944))
* **onboarding:** specrails-core Onboarding v1 (RFC-001) ([e08dda5](https://github.com/fjpulidop/specrails-core/commit/e08dda520a23060a8af89bd2047661cd1f9b1b95))
* **product:** formalize OSS Maintainer persona Kai (backlog [#13](https://github.com/fjpulidop/specrails-core/issues/13)) ([#124](https://github.com/fjpulidop/specrails-core/issues/124)) ([f3d58e1](https://github.com/fjpulidop/specrails-core/commit/f3d58e1071307b200178d59940543bebfcfc47fb))
* rename package to specrails-core, add CI/CD release pipeline ([def4013](https://github.com/fjpulidop/specrails-core/commit/def40135e58b2ae52d47109faff228081b4ec77f))
* **setup:** extend /setup --update to check command template checksums ([#126](https://github.com/fjpulidop/specrails-core/issues/126)) ([55c9743](https://github.com/fjpulidop/specrails-core/commit/55c97439ad9b250abcf0bd2bd945a60b33759969))
* sync dynamic pipeline + markdown log viewer to templates ([12cc945](https://github.com/fjpulidop/specrails-core/commit/12cc9455b3e42ff8f5863c2b53dbd0b4e0f41a89))
* upgrade integration-contract to v2.0 for dual-CLI support (SPEA-510) ([f92168d](https://github.com/fjpulidop/specrails-core/commit/f92168d9bbc289a2e5df94df499019e147d5b7f1))
* **web-manager:** add zombie job detection and auto-termination ([#128](https://github.com/fjpulidop/specrails-core/issues/128)) ([0f8c718](https://github.com/fjpulidop/specrails-core/commit/0f8c71876d4e191eb2c9cbbfc67c73de0eb9a462))
* wire sr-security-reviewer into /setup command ([3bdc229](https://github.com/fjpulidop/specrails-core/commit/3bdc229a8aa8306451ec0ca918943c37b5777300))
* wire sr-test-writer into /setup command ([dcb82ec](https://github.com/fjpulidop/specrails-core/commit/dcb82ec25f3d93b1e578d0963339af405d71e717))


### Bug Fixes

* add border-radius to glass-card utility ([5b7deb3](https://github.com/fjpulidop/specrails-core/commit/5b7deb398ba424d5ac67a6400cfe468559ca28c1))
* add card background and border-radius to RecentJobs ([7213288](https://github.com/fjpulidop/specrails-core/commit/72132883ca61ea118308e1d128d661df5a3c3312))
* add gap-check logic to /setup for idempotent re-runs (SPEA-472) ([3bdc7c2](https://github.com/fjpulidop/specrails-core/commit/3bdc7c25bbff2db8b508dacfb69239fd69f7613e))
* add missing -e flag to echo in installer prompt ([#35](https://github.com/fjpulidop/specrails-core/issues/35)) ([68c3e1b](https://github.com/fjpulidop/specrails-core/commit/68c3e1b70bc26e6337d612710be38f42bea2d010))
* add missing deps to web-manager template causing broken styles ([5ca88d0](https://github.com/fjpulidop/specrails-core/commit/5ca88d0d8d8a25b7864f8b9b8ecaec0cd5a09906))
* add missing Dracula color variables and utility classes to globals.css ([2e8f745](https://github.com/fjpulidop/specrails-core/commit/2e8f745840965742e98e364f4ba74a625621bb39))
* add propose-spec command to setup installation flow ([e34ac4b](https://github.com/fjpulidop/specrails-core/commit/e34ac4b0ee25c49ffdc10148878d9afe40eb1f89))
* adjust collapsed chat icon to pt-6 ([a186f59](https://github.com/fjpulidop/specrails-core/commit/a186f59c9f9d08372a77353fbd83cef55d7a92c4))
* align collapsed chat icon to top with breathing room ([517026c](https://github.com/fjpulidop/specrails-core/commit/517026c8e5bc3ad0fe4f1f97456010158a0d842d))
* align collapsed chat icon with page content header height ([a7dae7d](https://github.com/fjpulidop/specrails-core/commit/a7dae7db0d8e0f9ece1f9195aaa91859650353c5))
* auto-close GitHub issues when implement pipeline ships ([68ffd11](https://github.com/fjpulidop/specrails-core/commit/68ffd11a567b5eb2599a69381db5df0fb8583b59))
* cache dashboard data at module level to prevent flicker on navigation ([6fb4faa](https://github.com/fjpulidop/specrails-core/commit/6fb4faa8fb26367b94d2664b018285b027a4d45c))
* change default ports to 4200 (server) and 4201 (client) ([fb3a83f](https://github.com/fjpulidop/specrails-core/commit/fb3a83fc6306aa78fcfa666502a373a23d1fde55))
* **ci:** remove non-existent test-doctor.sh from test runner ([d84f6bf](https://github.com/fjpulidop/specrails-core/commit/d84f6bf85b1bb5fa132d528857f2049831ddaf60))
* **ci:** run actual test suite instead of suppressing all errors ([bc20972](https://github.com/fjpulidop/specrails-core/commit/bc20972f95c267b578ab16c42086b2e69313e766))
* clean up setup-templates after update when no /setup re-run needed ([e605027](https://github.com/fjpulidop/specrails-core/commit/e60502710602a77a432bcea8105ea1c3e2c9409d))
* **cli:** replace execSync with spawnSync to eliminate command injection ([32631d9](https://github.com/fjpulidop/specrails-core/commit/32631d98b19b17d8a4b91153a416a57d7fc673e6))
* **core:** detect OAuth sessions in auth check (Claude Pro/Max users) ([be10d18](https://github.com/fjpulidop/specrails-core/commit/be10d18ae89b9de1d62906ccd49339b846b124b1))
* detect when update.sh runs from specrails source repo ([acc6d3e](https://github.com/fjpulidop/specrails-core/commit/acc6d3efdb8d479f6121312632d14f88ac4a8841))
* **docs:** remove DeckDex-contaminated documentation files ([#129](https://github.com/fjpulidop/specrails-core/issues/129)) ([0785f05](https://github.com/fjpulidop/specrails-core/commit/0785f05ae6386f2c2e2b2ce832a8217a3458cf08))
* **docs:** remove DeckDex-contaminated documentation files ([#131](https://github.com/fjpulidop/specrails-core/issues/131)) ([69aa4e9](https://github.com/fjpulidop/specrails-core/commit/69aa4e902532c5dbbd52d22de103fa17eea10ab5))
* expose phasesForCommand as public method on QueueManager ([b573964](https://github.com/fjpulidop/specrails-core/commit/b5739649c69981f87f955fe5819f928836f7956b))
* ImplementWizard always uses /specrails:implement, never batch-implement ([3fc1626](https://github.com/fjpulidop/specrails-core/commit/3fc1626f0d13e4f4f1bdf6d123ff0192baa05774))
* ImplementWizard sends single command with all issues instead of one per issue ([9e7a701](https://github.com/fjpulidop/specrails-core/commit/9e7a701b590ff3223c514a3265412a5255886798))
* ImplementWizard uses /specrails:batch-implement when multiple issues selected ([61d6154](https://github.com/fjpulidop/specrails-core/commit/61d6154346c3ef3002ce872bb58dd978a3c458f2))
* JobDetailPage uses shared WS_URL and stable useCallback for live logs ([ef53ddd](https://github.com/fjpulidop/specrails-core/commit/ef53ddd353effd83732119c4f4c2f70be24d5ede))
* LogViewer only renders log and result events to prevent duplicates ([9dda2d4](https://github.com/fjpulidop/specrails-core/commit/9dda2d41b377709fcd70b832d82b872a29c8fa53))
* lower collapsed chat icon padding to pt-8 ([44fb60d](https://github.com/fjpulidop/specrails-core/commit/44fb60df7a8ea45511839e4521f2fc226cc61841))
* make do_core and do_web_manager selective updates ([56f185c](https://github.com/fjpulidop/specrails-core/commit/56f185cdef7759bb1fec9e5881b23081214755ae))
* make job rows clickable instead of showing a View button ([eca7239](https://github.com/fjpulidop/specrails-core/commit/eca72396bbc162d230ce3b8dcd4c2a6e099fb85b))
* move propose-feature.md to templates/commands/specrails/ ([fa78822](https://github.com/fjpulidop/specrails-core/commit/fa78822de6a9e06fe09ec67345745f01ced5454d))
* navbar tooltips render above chat panel with z-50 ([40c64ff](https://github.com/fjpulidop/specrails-core/commit/40c64ffbda754084b5d483332c1d72f2951d14f2))
* pass command as single -p argument to claude CLI ([4a36d87](https://github.com/fjpulidop/specrails-core/commit/4a36d870e5e6b59aea76dc3030697d6137e09bc4))
* persist display text from structured events as log entries in DB ([eaa8770](https://github.com/fjpulidop/specrails-core/commit/eaa87702a0204f21a716508e221944434bdf6296))
* prompt for target repo when installer runs from specrails source ([#33](https://github.com/fjpulidop/specrails-core/issues/33)) ([165390e](https://github.com/fjpulidop/specrails-core/commit/165390ed7d26ddcb80ec1b8e41415575fcf3af29))
* pull --rebase before push in Sync VERSION step (SPEA-438) ([b4408ed](https://github.com/fjpulidop/specrails-core/commit/b4408edb688344a2cf75936b1de3006def7a7b63))
* remove Active Job section from DashboardPage home ([b06192b](https://github.com/fjpulidop/specrails-core/commit/b06192bbe5ffdd5ad20e6521631edd9ebb7d98db))
* remove duplicate log entries by only using 'log' messages for live streaming ([1976680](https://github.com/fjpulidop/specrails-core/commit/19766809a0bb3b1545ce114febe229a776d93638))
* remove local keyword outside functions and add test suite ([9294a42](https://github.com/fjpulidop/specrails-core/commit/9294a42a51c61a1d12f3746db211b7fad1ebfa90))
* remove npm ci from workflows — package has no dependencies ([32b65e4](https://github.com/fjpulidop/specrails-core/commit/32b65e47bece78c6870ad806db7f787b5cdb7a90))
* remove unused destructured vars from DashboardPage after ActiveJob removal ([140ed17](https://github.com/fjpulidop/specrails-core/commit/140ed171e1dfc44fe1adea1d27d37ddd469edd44))
* replace generic Activity icon with Dracula-styled specrails wordmark ([9046d19](https://github.com/fjpulidop/specrails-core/commit/9046d196d4e645903da739d1cb0b09ce379ef720))
* replace generic dark theme with authentic Dracula colors ([acc6cd8](https://github.com/fjpulidop/specrails-core/commit/acc6cd8d7d7660d8009adabceda9f6c3170eb4c6))
* replace specrails.dev link with Docs button pointing to /docs ([f3dfc38](https://github.com/fjpulidop/specrails-core/commit/f3dfc38be19c5fe913557b996675defa999a0eaa))
* replace ugly rotated CHAT text with centered Dracula-styled icon ([da29d54](https://github.com/fjpulidop/specrails-core/commit/da29d54362f332ff05245ef5e7f6b5b8626473d4))
* resolve slash commands by reading skill markdown and substituting \$ARGUMENTS ([17ab964](https://github.com/fjpulidop/specrails-core/commit/17ab96475098823b8ef7ed980763307a91ce0b7f))
* route /jobs/:id to JobDetailPage instead of DashboardPage ([6fec149](https://github.com/fjpulidop/specrails-core/commit/6fec149aa2e06d68916797042aa74175818033f9))
* **security:** replace execSync+string-concat with spawnSync+argv array (HIGH-01) ([01e7b44](https://github.com/fjpulidop/specrails-core/commit/01e7b44391c31d01c0d7e007fb38fc4e5f3f7707))
* setup wizard missing 5 commands from selection and generation ([176c8ad](https://github.com/fjpulidop/specrails-core/commit/176c8ad769fb9a5a5f3d364c7793c84a9709382e))
* stop closing issues at PR creation, rely on Closes #N on merge ([d945060](https://github.com/fjpulidop/specrails-core/commit/d945060fa055aa3d94d0d2c472c5c3fcad07e187))
* support curl-pipe installation by detecting BASH_SOURCE absence ([3471f09](https://github.com/fjpulidop/specrails-core/commit/3471f09bf9538e6037dad6c5ad70ed3290bb9eed))
* suppress raw JSON noise from user/system events in log viewer ([409c315](https://github.com/fjpulidop/specrails-core/commit/409c31545893f3df403bcd8eb0494d16adf97d71))
* **tests:** bypass Claude CLI/API key prereqs in install.sh test suite ([4d6bdb6](https://github.com/fjpulidop/specrails-core/commit/4d6bdb6a82a2c2a25c0735d9d5bf98694f8eb900))
* **tests:** replace ((X++)) with POSIX-safe arithmetic to fix CI ([c43c28c](https://github.com/fjpulidop/specrails-core/commit/c43c28c6283c5e5b6d8ec3e245eb289e1814e947))
* toast uses glass-card style instead of Sonner's default black background ([0d85c4a](https://github.com/fjpulidop/specrails-core/commit/0d85c4ab3413ad979b62f474b3d70e8efedb897b))
* update README and CLAUDE.md for specrails-core rename ([a3b21b1](https://github.com/fjpulidop/specrails-core/commit/a3b21b1bafcb653414195aab315a9ccde0198561))
* update remaining unprefixed /implement and /why refs in templates ([6495d4e](https://github.com/fjpulidop/specrails-core/commit/6495d4ecb2c67a439eba2e1292c94a647d8918ad))
* update.sh prompts/skills not tracked in manifest causing false "changed" reports ([24cdeff](https://github.com/fjpulidop/specrails-core/commit/24cdeff08d4a951150b5bf0c7f4a994d2327864d))
* update.sh skipped web-manager sync due to early version check exit ([c7854ac](https://github.com/fjpulidop/specrails-core/commit/c7854ac2c76fa6ed7ff26e370f21f919e8e17727))
* use content-aware checksums instead of version-only comparison ([f0c7826](https://github.com/fjpulidop/specrails-core/commit/f0c7826765598b465cf06995661f7dd95e55c146))
* use harmonious Dracula colors for status pie chart ([d67f616](https://github.com/fjpulidop/specrails-core/commit/d67f6163da307b0924703213c31dc8d6e2d9dd2d))
* use purple/pink/orange for DailyThroughput bar chart ([e4fb50b](https://github.com/fjpulidop/specrails-core/commit/e4fb50b6be5bacd1cc1830d177646cffecbb286f))
* use SharedWebSocket in JobDetailPage to prevent duplicate logs ([c2a8ff2](https://github.com/fjpulidop/specrails-core/commit/c2a8ff23bfbaf10d124e20b7d5ecb3446279eb0d))
* web-manager build script path and PostCSS parent conflict ([bba6a38](https://github.com/fjpulidop/specrails-core/commit/bba6a38e286a2f9ef9add6410f03485a7bba3295))
* widen RecentJobs column headers to prevent text overlap ([8d1b959](https://github.com/fjpulidop/specrails-core/commit/8d1b959ee0da0092b172c7ad7807ed4c27af6742))

## [1.8.0](https://github.com/fjpulidop/specrails-core/compare/v1.7.3...v1.8.0) (2026-03-21)


### Features

* add --provider CLI flag to install.sh arg parser (SPEA-517) ([44dac30](https://github.com/fjpulidop/specrails-core/commit/44dac30b6bd5de7a3bfa94da3625f2246c659c1a))
* add dual permissions config generation for Codex support (SPEA-508) ([7d32bcf](https://github.com/fjpulidop/specrails-core/commit/7d32bcff647abec7b1a5076f28b2439658ea5f6d))
* add dual-format agent generation for Codex compatibility (SPEA-509) ([7b398fd](https://github.com/fjpulidop/specrails-core/commit/7b398fd483d12e34362a678a03a877af9da754d3))
* add provider detection and directory abstraction for Codex support (SPEA-506) ([a8a06f5](https://github.com/fjpulidop/specrails-core/commit/a8a06f502e4727ee5d7151cc49972f0076eae693))
* migrate /specrails:* commands to Skills format for Codex compatibility (SPEA-507) ([c080b31](https://github.com/fjpulidop/specrails-core/commit/c080b310c1934316577406028fc5067ddb141944))
* upgrade integration-contract to v2.0 for dual-CLI support (SPEA-510) ([f92168d](https://github.com/fjpulidop/specrails-core/commit/f92168d9bbc289a2e5df94df499019e147d5b7f1))


### Bug Fixes

* add gap-check logic to /setup for idempotent re-runs (SPEA-472) ([3bdc7c2](https://github.com/fjpulidop/specrails-core/commit/3bdc7c25bbff2db8b508dacfb69239fd69f7613e))
* pull --rebase before push in Sync VERSION step (SPEA-438) ([b4408ed](https://github.com/fjpulidop/specrails-core/commit/b4408edb688344a2cf75936b1de3006def7a7b63))

## [1.7.3](https://github.com/fjpulidop/specrails-core/compare/v1.7.2...v1.7.3) (2026-03-20)


### Bug Fixes

* **core:** detect OAuth sessions in auth check (Claude Pro/Max users) ([be10d18](https://github.com/fjpulidop/specrails-core/commit/be10d18ae89b9de1d62906ccd49339b846b124b1))

## [1.7.2](https://github.com/fjpulidop/specrails-core/compare/v1.7.1...v1.7.2) (2026-03-20)


### Bug Fixes

* **ci:** remove non-existent test-doctor.sh from test runner ([d84f6bf](https://github.com/fjpulidop/specrails-core/commit/d84f6bf85b1bb5fa132d528857f2049831ddaf60))
* **ci:** run actual test suite instead of suppressing all errors ([bc20972](https://github.com/fjpulidop/specrails-core/commit/bc20972f95c267b578ab16c42086b2e69313e766))
* **cli:** replace execSync with spawnSync to eliminate command injection ([32631d9](https://github.com/fjpulidop/specrails-core/commit/32631d98b19b17d8a4b91153a416a57d7fc673e6))
* **security:** replace execSync+string-concat with spawnSync+argv array (HIGH-01) ([01e7b44](https://github.com/fjpulidop/specrails-core/commit/01e7b44391c31d01c0d7e007fb38fc4e5f3f7707))
* **tests:** replace ((X++)) with POSIX-safe arithmetic to fix CI ([c43c28c](https://github.com/fjpulidop/specrails-core/commit/c43c28c6283c5e5b6d8ec3e245eb289e1814e947))

## [1.7.1](https://github.com/fjpulidop/specrails-core/compare/v1.7.0...v1.7.1) (2026-03-20)


### Bug Fixes

* **tests:** bypass Claude CLI/API key prereqs in install.sh test suite ([1641212](https://github.com/fjpulidop/specrails-core/commit/16412129ef9faa3115d6136e29506ea2c5ee7973))
* **tests:** bypass Claude CLI/API key prereqs in install.sh test suite ([4d6bdb6](https://github.com/fjpulidop/specrails-core/commit/4d6bdb6a82a2c2a25c0735d9d5bf98694f8eb900))

## [1.7.0](https://github.com/fjpulidop/specrails-core/compare/v1.6.1...v1.7.0) (2026-03-20)


### Features

* **agents:** add performance regression detector agent and CI workflow ([#133](https://github.com/fjpulidop/specrails-core/issues/133)) ([693d6ef](https://github.com/fjpulidop/specrails-core/commit/693d6efce2ab854063759db13fa234f9a6663fa5))
* **commands:** add smart merge conflict resolver (backlog [#3](https://github.com/fjpulidop/specrails-core/issues/3)) ([#134](https://github.com/fjpulidop/specrails-core/issues/134)) ([562b237](https://github.com/fjpulidop/specrails-core/commit/562b23720a5d35f703effb830ddbdc22590fda6e))
* **commands:** add VPC context-aware scoring to refactor-recommender ([#135](https://github.com/fjpulidop/specrails-core/issues/135)) ([ad0c195](https://github.com/fjpulidop/specrails-core/commit/ad0c1953059309906d76125f5bef615a54cc5e1c))
* **web-manager:** add zombie job detection and auto-termination ([#128](https://github.com/fjpulidop/specrails-core/issues/128)) ([0f8c718](https://github.com/fjpulidop/specrails-core/commit/0f8c71876d4e191eb2c9cbbfc67c73de0eb9a462))

## [1.6.1](https://github.com/fjpulidop/specrails-core/compare/v1.6.0...v1.6.1) (2026-03-20)


### Bug Fixes

* **docs:** remove DeckDex-contaminated documentation files ([#129](https://github.com/fjpulidop/specrails-core/issues/129)) ([0785f05](https://github.com/fjpulidop/specrails-core/commit/0785f05ae6386f2c2e2b2ce832a8217a3458cf08))
* **docs:** remove DeckDex-contaminated documentation files ([#131](https://github.com/fjpulidop/specrails-core/issues/131)) ([69aa4e9](https://github.com/fjpulidop/specrails-core/commit/69aa4e902532c5dbbd52d22de103fa17eea10ab5))

## [1.6.0](https://github.com/fjpulidop/specrails-core/compare/v1.5.0...v1.6.0) (2026-03-20)


### Features

* **setup:** extend /setup --update to check command template checksums ([#126](https://github.com/fjpulidop/specrails-core/issues/126)) ([55c9743](https://github.com/fjpulidop/specrails-core/commit/55c97439ad9b250abcf0bd2bd945a60b33759969))

## [1.5.0](https://github.com/fjpulidop/specrails-core/compare/v1.4.0...v1.5.0) (2026-03-20)


### Features

* **commands:** add /specrails:opsx-diff change diff visualizer (backlog [#16](https://github.com/fjpulidop/specrails-core/issues/16)) ([#122](https://github.com/fjpulidop/specrails-core/issues/122)) ([5109726](https://github.com/fjpulidop/specrails-core/commit/5109726a81efc18b93fce3334f3d0f9e4bd4cd8f))
* **commands:** add /specrails:telemetry agent telemetry & cost tracking ([#123](https://github.com/fjpulidop/specrails-core/issues/123)) ([38eea04](https://github.com/fjpulidop/specrails-core/commit/38eea04dbb1d3ed5d5a5b13eb8819e9b96853d90))
* **product:** formalize OSS Maintainer persona Kai (backlog [#13](https://github.com/fjpulidop/specrails-core/issues/13)) ([#124](https://github.com/fjpulidop/specrails-core/issues/124)) ([f3d58e1](https://github.com/fjpulidop/specrails-core/commit/f3d58e1071307b200178d59940543bebfcfc47fb))

## [1.4.0](https://github.com/fjpulidop/specrails-core/compare/v1.3.0...v1.4.0) (2026-03-20)


### Features

* **commands:** add /specrails:memory-inspect agent memory inspector ([#119](https://github.com/fjpulidop/specrails-core/issues/119)) ([e81bc29](https://github.com/fjpulidop/specrails-core/commit/e81bc29b15b2698dc8aaaee1c94db9a4da755eb5))
* **commands:** add /specrails:vpc-drift VPC persona drift detection (backlog [#12](https://github.com/fjpulidop/specrails-core/issues/12)) ([#120](https://github.com/fjpulidop/specrails-core/issues/120)) ([49ac863](https://github.com/fjpulidop/specrails-core/commit/49ac863fbc88f7eab9a5fdff2942d1df85130b18))

## [1.3.0](https://github.com/fjpulidop/specrails-core/compare/v1.2.0...v1.3.0) (2026-03-20)


### Features

* add agent personality customization (backlog [#15](https://github.com/fjpulidop/specrails-core/issues/15)) ([#115](https://github.com/fjpulidop/specrails-core/issues/115)) ([f87e2dd](https://github.com/fjpulidop/specrails-core/commit/f87e2dd8520331e2b9662ae74f49a444386a7d0e))
* **commands:** add /specrails:retry smart failure recovery ([#117](https://github.com/fjpulidop/specrails-core/issues/117)) ([2cf08d4](https://github.com/fjpulidop/specrails-core/commit/2cf08d4fcf8de7c27e4257ac040838af235b821d))

## [1.2.0](https://github.com/fjpulidop/specrails-core/compare/v1.1.0...v1.2.0) (2026-03-20)


### Features

* **commands:** extend /specrails:health-check with static code analysis ([#109](https://github.com/fjpulidop/specrails-core/issues/109)) ([3ab3fde](https://github.com/fjpulidop/specrails-core/commit/3ab3fdee48f97e07a9005bab96116c5536257a60))

## [1.1.0](https://github.com/fjpulidop/specrails-core/compare/v1.0.1...v1.1.0) (2026-03-20)


### Features

* **agents:** enhance sr-doc-sync with drift detection and severity ([56e9280](https://github.com/fjpulidop/specrails-core/commit/56e9280462bbf1afc64eff4fc8f1e2d063c24359))
* **onboarding:** specrails-core Onboarding v1 (RFC-001) ([e08dda5](https://github.com/fjpulidop/specrails-core/commit/e08dda520a23060a8af89bd2047661cd1f9b1b95))
* wire sr-security-reviewer into /setup command ([3bdc229](https://github.com/fjpulidop/specrails-core/commit/3bdc229a8aa8306451ec0ca918943c37b5777300))
* wire sr-test-writer into /setup command ([dcb82ec](https://github.com/fjpulidop/specrails-core/commit/dcb82ec25f3d93b1e578d0963339af405d71e717))

## [1.0.1](https://github.com/fjpulidop/specrails-core/compare/v1.0.0...v1.0.1) (2026-03-19)


### Bug Fixes

* update README and CLAUDE.md for specrails-core rename ([a3b21b1](https://github.com/fjpulidop/specrails-core/commit/a3b21b1bafcb653414195aab315a9ccde0198561))

## 1.0.0 (2026-03-19)


### ⚠ BREAKING CHANGES

* All commands renamed from /<name> to /specrails:<name>. All agent files renamed from <name>.md to sr-<name>.md. Existing installations are auto-migrated by update.sh.

### Features

* /specrails:propose-feature command template ([85ce947](https://github.com/fjpulidop/specrails-core/commit/85ce947f0c35c977549cd222d6da2367b1d7e4f7))
* add --root-dir param to install.sh for monorepos ([#27](https://github.com/fjpulidop/specrails-core/issues/27)) ([e74ef84](https://github.com/fjpulidop/specrails-core/commit/e74ef846baaeaf2230e9a152f1b9e133255714cf))
* add --root-dir parameter to install.sh for monorepo support ([77cd24b](https://github.com/fjpulidop/specrails-core/commit/77cd24bdc805c884532c8e25b028ee0ed210a031))
* add --yes flag to install.sh for non-interactive mode ([29173cd](https://github.com/fjpulidop/specrails-core/commit/29173cdca11c9b02f0a91eb59efd7dd64ae4ff79))
* add /specrails:propose-feature command template for Feature Proposal Modal ([756ed30](https://github.com/fjpulidop/specrails-core/commit/756ed3061091bd532f8e7c6558cfa52fa5297ae9))
* add agent confidence scoring & validation framework ([c8db883](https://github.com/fjpulidop/specrails-core/commit/c8db883b4fe4b1c2fbbfaa499462cc288084ce72))
* add agent confidence scoring & validation framework ([#37](https://github.com/fjpulidop/specrails-core/issues/37)) ([b95f97f](https://github.com/fjpulidop/specrails-core/commit/b95f97fda91f8fedd4b9f75dcebe327023a73e23))
* add agent post-mortem & failure learning loop ([047e20c](https://github.com/fjpulidop/specrails-core/commit/047e20cbaa2fff0af5e6f1f9c2a19f2ac87408c7))
* add agent post-mortem & failure learning loop ([#39](https://github.com/fjpulidop/specrails-core/issues/39)) ([e6c519a](https://github.com/fjpulidop/specrails-core/commit/e6c519a3e5e349293dfb7b7365b861269ff4e7e5))
* add agent workflow system and product-driven development setup ([98ab9f5](https://github.com/fjpulidop/specrails-core/commit/98ab9f520b9559ac059234e0d5a21ceb347d918d))
* add agent workflow system for product-driven development ([2fe2071](https://github.com/fjpulidop/specrails-core/commit/2fe20717af77877d44cf7284ed6afd121fd13667))
* add AI-powered in-context help system ([17a0a8c](https://github.com/fjpulidop/specrails-core/commit/17a0a8c7558f391a390ed09bfc7885fc80571512))
* add AI-powered in-context help system ([#45](https://github.com/fjpulidop/specrails-core/issues/45)) ([bd0a337](https://github.com/fjpulidop/specrails-core/commit/bd0a3373f4cf4e16aaed56a703d2351f41be1c18))
* add automated test writer agent (Phase 3c in implement pipeline) ([959b485](https://github.com/fjpulidop/specrails-core/commit/959b48530f9954940810654c8b98447bed5f5af3))
* add backlog sync conflict detection ([241849b](https://github.com/fjpulidop/specrails-core/commit/241849b9834e90ea0b7d1281fac85985a7f2e75d))
* add backlog sync conflict detection ([#41](https://github.com/fjpulidop/specrails-core/issues/41)) ([0bb1421](https://github.com/fjpulidop/specrails-core/commit/0bb14211c16a5e53e7497589c36b30cc99afcaff))
* add backwards compatibility impact analyzer ([4108c1c](https://github.com/fjpulidop/specrails-core/commit/4108c1cbb64bbff43a02e35c3290b2ea12be3584))
* add backwards compatibility impact analyzer ([#44](https://github.com/fjpulidop/specrails-core/issues/44)) ([13255d8](https://github.com/fjpulidop/specrails-core/commit/13255d8af4cc6ebe9d506d936d1d0e8ab754788f))
* add batch implementation orchestrator (/batch-implement) ([eb2a81b](https://github.com/fjpulidop/specrails-core/commit/eb2a81b0d757789f0e40f8e31a451dcd3a62b5d3))
* add column headers to RecentJobs table ([42c33de](https://github.com/fjpulidop/specrails-core/commit/42c33de52440c7ae6c6362786810157628e3a80f))
* add date range filter to RecentJobs ([6151321](https://github.com/fjpulidop/specrails-core/commit/6151321d2eb90d3871dd4accccef1e775ea2bbea))
* add doc-sync agent for automated documentation updates ([#7](https://github.com/fjpulidop/specrails-core/issues/7)) ([66f18ac](https://github.com/fjpulidop/specrails-core/commit/66f18ac0bdfd7603fe4dd545459816ad934493bb))
* add doc-sync agent, refactor-recommender, and health-check commands ([daa9e81](https://github.com/fjpulidop/specrails-core/commit/daa9e81b5051de4fa3e0dd0df22e5799657a70b4))
* add health-check dashboard command for quality monitoring ([#9](https://github.com/fjpulidop/specrails-core/issues/9)) ([4b1e846](https://github.com/fjpulidop/specrails-core/commit/4b1e8468d7edf89af569d149f0039319d13d7aa8))
* add JIRA integration for project labels and epic grouping ([ec054a4](https://github.com/fjpulidop/specrails-core/commit/ec054a4e5647c7536c3d43beb4755f8a734e5882))
* add job queueing with kill support to web-manager ([#59](https://github.com/fjpulidop/specrails-core/issues/59)) ([d5f735c](https://github.com/fjpulidop/specrails-core/commit/d5f735c4a772f6759d39e008d3ae13aade000834))
* add npm package distribution channel ([c26f11e](https://github.com/fjpulidop/specrails-core/commit/c26f11ef70117c3e7d763c9906298242c562f058))
* add refactor-recommender command for tech debt analysis ([#11](https://github.com/fjpulidop/specrails-core/issues/11)) ([48d5611](https://github.com/fjpulidop/specrails-core/commit/48d5611336fb447c39a3f444dadb9aadd766bf2e))
* add smart failure recovery and retry to implement pipeline ([a86dd6d](https://github.com/fjpulidop/specrails-core/commit/a86dd6d8108630418487ff1f70409696af890818))
* add smart feature ordering & dependency detection ([fad212f](https://github.com/fjpulidop/specrails-core/commit/fad212f4ac418aab0b3fe16c9c25caeff8e2f92d))
* add smart feature ordering & dependency detection ([#38](https://github.com/fjpulidop/specrails-core/issues/38)) ([ada7d2c](https://github.com/fjpulidop/specrails-core/commit/ada7d2c6dc0ccd9d55e2137d7e361c2dd3ab4610))
* add smart merge conflict resolver for multi-feature pipelines ([a4c97ad](https://github.com/fjpulidop/specrails-core/commit/a4c97ad4c9a6086f634f45249e41286a02f194fa)), closes [#3](https://github.com/fjpulidop/specrails-core/issues/3)
* add specialized layer reviewers ([f0263e6](https://github.com/fjpulidop/specrails-core/commit/f0263e657cf6370422819a9b449200bbba2ff35f))
* add specialized layer reviewers for frontend, backend, and security ([#40](https://github.com/fjpulidop/specrails-core/issues/40)) ([91ea217](https://github.com/fjpulidop/specrails-core/commit/91ea217fc2a0a9b1d71815cb3f83255ae917b908))
* add SQLite persistence and stream-json parsing to web-manager ([#57](https://github.com/fjpulidop/specrails-core/issues/57)) ([85a68b8](https://github.com/fjpulidop/specrails-core/commit/85a68b8332048d2e38e0b722a48cb76583ac4cd5))
* add sr- prefix namespace for Volt agent compatibility ([49e39c4](https://github.com/fjpulidop/specrails-core/commit/49e39c423d490099baaf17bc6210bf622fad2f87))
* add sr- prefix namespace to all agents and sr: namespace to commands ([e86f0ed](https://github.com/fjpulidop/specrails-core/commit/e86f0ede6037a066a9259be50e846981dd8159e4))
* add srm CLI wrapper for terminal-to-web-manager bridge ([#58](https://github.com/fjpulidop/specrails-core/issues/58)) ([4e6dc58](https://github.com/fjpulidop/specrails-core/commit/4e6dc58652de8b05223ac93f48c9d4552e0c9113))
* add status filter, job details, and clear jobs modal to RecentJobs ([f75f123](https://github.com/fjpulidop/specrails-core/commit/f75f123bd21b61f327da22c20bdd2028182dcc74))
* add versioning and update system for specrails installations ([b4a6a16](https://github.com/fjpulidop/specrails-core/commit/b4a6a16b496695ef71df2b04eec8e4a21c9938e6))
* add web manager MVP - Pipeline Monitor dashboard ([54b8e68](https://github.com/fjpulidop/specrails-core/commit/54b8e683057c076b05ae14d82aba7d0c04d884d3)), closes [#29](https://github.com/fjpulidop/specrails-core/issues/29)
* automated test writer agent ([25afcc5](https://github.com/fjpulidop/specrails-core/commit/25afcc5c9cc403156ff40f97a6c7082eb8b4defd))
* batch orchestrator and smart failure recovery ([#8](https://github.com/fjpulidop/specrails-core/issues/8), [#17](https://github.com/fjpulidop/specrails-core/issues/17)) ([3d8667d](https://github.com/fjpulidop/specrails-core/commit/3d8667d2056362a480fcfe0d4ac197f4e1bec721))
* chat panel ([#79](https://github.com/fjpulidop/specrails-core/issues/79)) and analytics dashboard ([#80](https://github.com/fjpulidop/specrails-core/issues/80)) ([1a4bea5](https://github.com/fjpulidop/specrails-core/commit/1a4bea51c4b14d9bd9acb2b39ce1621cdf413c73))
* Chat panel + Analytics dashboard ([bd58406](https://github.com/fjpulidop/specrails-core/commit/bd58406191764eea8cc57aa2f9bf9a3e358cf8cb))
* complete UI/UX redesign of web-manager with Tailwind + shadcn/ui ([#69](https://github.com/fjpulidop/specrails-core/issues/69)) ([2993e8b](https://github.com/fjpulidop/specrails-core/commit/2993e8bedaacd4d0b1794b0c8d33f88b2aecd4b4))
* dynamic pipeline phases per command and fix log streaming ([bc1ef91](https://github.com/fjpulidop/specrails-core/commit/bc1ef912ab2470661127d65fd975e39df46842ea))
* dynamic pipeline phases, live log streaming, and markdown log viewer ([5b7bc39](https://github.com/fjpulidop/specrails-core/commit/5b7bc39a3d6e90f4305ee5f984b61a51df90d82e))
* implement security reviewer agent, dry-run mode, and OSS maintainer persona ([2a17c68](https://github.com/fjpulidop/specrails-core/commit/2a17c6811d8779a140057ab56ea5acfc56bf8805))
* integrate web manager notifications into implement pipeline ([a64e7c2](https://github.com/fjpulidop/specrails-core/commit/a64e7c2aeb1b7ef9cb39bc8a5b8511847e91fe60))
* JIRA integration for project labels and epic grouping ([b72a610](https://github.com/fjpulidop/specrails-core/commit/b72a610d9f7cc007215e7c449aa002fb838ff15c))
* rename package to specrails-core, add CI/CD release pipeline ([def4013](https://github.com/fjpulidop/specrails-core/commit/def40135e58b2ae52d47109faff228081b4ec77f))
* security reviewer agent, dry-run mode, and OSS maintainer persona ([60f4ad0](https://github.com/fjpulidop/specrails-core/commit/60f4ad088db8815c86bbba59bd65ef7bc2dc8220))
* smart merge conflict resolver for multi-feature pipelines ([5472fa5](https://github.com/fjpulidop/specrails-core/commit/5472fa5cca98b370996b53568328fe76f3be9dcc))
* sprint 1 - security reviewer, dry-run mode, OSS persona + auto-close issues ([e71e8f2](https://github.com/fjpulidop/specrails-core/commit/e71e8f2d1b1d8eafeed1b1dc1fc64fbc755958aa))
* sync dynamic pipeline + markdown log viewer to templates ([12cc945](https://github.com/fjpulidop/specrails-core/commit/12cc9455b3e42ff8f5863c2b53dbd0b4e0f41a89))
* web manager MVP + versioning & update system ([75b8b7d](https://github.com/fjpulidop/specrails-core/commit/75b8b7dfe58e3eb7f9b2b2cef01c304ed3d68c9e))
* web-manager v2 — SQLite, CLI, queueing, and UI redesign ([3478ca4](https://github.com/fjpulidop/specrails-core/commit/3478ca4d2fb205dfe9ecc05181a015d7e2bd23ed))


### Bug Fixes

* add /specrails:propose-spec to setup installation flow (v0.7.1) ([d1cb459](https://github.com/fjpulidop/specrails-core/commit/d1cb45959a3324cb03d5dda500b9cb7590c4fe8d))
* add border-radius to glass-card utility ([5b7deb3](https://github.com/fjpulidop/specrails-core/commit/5b7deb398ba424d5ac67a6400cfe468559ca28c1))
* add card background and border-radius to RecentJobs ([7213288](https://github.com/fjpulidop/specrails-core/commit/72132883ca61ea118308e1d128d661df5a3c3312))
* add missing -e flag to echo in installer prompt ([3a3fed4](https://github.com/fjpulidop/specrails-core/commit/3a3fed4cecf55c1e108f406811eafd95c9748a04))
* add missing -e flag to echo in installer prompt ([#35](https://github.com/fjpulidop/specrails-core/issues/35)) ([68c3e1b](https://github.com/fjpulidop/specrails-core/commit/68c3e1b70bc26e6337d612710be38f42bea2d010))
* add missing deps to web-manager template ([2236764](https://github.com/fjpulidop/specrails-core/commit/22367645d0895eba149236aa14a932fcf525bca3))
* add missing deps to web-manager template causing broken styles ([5ca88d0](https://github.com/fjpulidop/specrails-core/commit/5ca88d0d8d8a25b7864f8b9b8ecaec0cd5a09906))
* add missing Dracula color variables and utility classes to globals.css ([2e8f745](https://github.com/fjpulidop/specrails-core/commit/2e8f745840965742e98e364f4ba74a625621bb39))
* add propose-spec command to setup installation flow ([e34ac4b](https://github.com/fjpulidop/specrails-core/commit/e34ac4b0ee25c49ffdc10148878d9afe40eb1f89))
* adjust collapsed chat icon to pt-6 ([a186f59](https://github.com/fjpulidop/specrails-core/commit/a186f59c9f9d08372a77353fbd83cef55d7a92c4))
* align collapsed chat icon to top with breathing room ([517026c](https://github.com/fjpulidop/specrails-core/commit/517026c8e5bc3ad0fe4f1f97456010158a0d842d))
* align collapsed chat icon with page content header height ([a7dae7d](https://github.com/fjpulidop/specrails-core/commit/a7dae7db0d8e0f9ece1f9195aaa91859650353c5))
* auto-close GitHub issues when implement pipeline ships ([68ffd11](https://github.com/fjpulidop/specrails-core/commit/68ffd11a567b5eb2599a69381db5df0fb8583b59))
* cache dashboard data at module level to prevent flicker on navigation ([6fb4faa](https://github.com/fjpulidop/specrails-core/commit/6fb4faa8fb26367b94d2664b018285b027a4d45c))
* change default ports to 4200 (server) and 4201 (client) ([fb3a83f](https://github.com/fjpulidop/specrails-core/commit/fb3a83fc6306aa78fcfa666502a373a23d1fde55))
* clean up setup-templates after update when no /setup re-run needed ([e605027](https://github.com/fjpulidop/specrails-core/commit/e60502710602a77a432bcea8105ea1c3e2c9409d))
* content-aware selective updates in update.sh ([6681552](https://github.com/fjpulidop/specrails-core/commit/6681552493945a2077d8d546b2a851857f52cac2))
* detect when update.sh runs from specrails source repo ([6898171](https://github.com/fjpulidop/specrails-core/commit/689817160da4f32f70f6b02f1e14a08cb0420bb8))
* detect when update.sh runs from specrails source repo ([acc6d3e](https://github.com/fjpulidop/specrails-core/commit/acc6d3efdb8d479f6121312632d14f88ac4a8841))
* expose phasesForCommand as public method on QueueManager ([b573964](https://github.com/fjpulidop/specrails-core/commit/b5739649c69981f87f955fe5819f928836f7956b))
* ImplementWizard always uses /specrails:implement, never batch-implement ([3fc1626](https://github.com/fjpulidop/specrails-core/commit/3fc1626f0d13e4f4f1bdf6d123ff0192baa05774))
* ImplementWizard sends single command with all issues instead of one per issue ([9e7a701](https://github.com/fjpulidop/specrails-core/commit/9e7a701b590ff3223c514a3265412a5255886798))
* ImplementWizard uses /specrails:batch-implement when multiple issues selected ([61d6154](https://github.com/fjpulidop/specrails-core/commit/61d6154346c3ef3002ce872bb58dd978a3c458f2))
* JobDetailPage uses shared WS_URL and stable useCallback for live logs ([ef53ddd](https://github.com/fjpulidop/specrails-core/commit/ef53ddd353effd83732119c4f4c2f70be24d5ede))
* LogViewer only renders log and result events to prevent duplicates ([9dda2d4](https://github.com/fjpulidop/specrails-core/commit/9dda2d41b377709fcd70b832d82b872a29c8fa53))
* lower collapsed chat icon padding to pt-8 ([44fb60d](https://github.com/fjpulidop/specrails-core/commit/44fb60df7a8ea45511839e4521f2fc226cc61841))
* make do_core and do_web_manager selective updates ([56f185c](https://github.com/fjpulidop/specrails-core/commit/56f185cdef7759bb1fec9e5881b23081214755ae))
* make job rows clickable instead of showing a View button ([eca7239](https://github.com/fjpulidop/specrails-core/commit/eca72396bbc162d230ce3b8dcd4c2a6e099fb85b))
* move propose-feature.md to templates/commands/specrails/ ([fa78822](https://github.com/fjpulidop/specrails-core/commit/fa78822de6a9e06fe09ec67345745f01ced5454d))
* navbar tooltips render above chat panel with z-50 ([40c64ff](https://github.com/fjpulidop/specrails-core/commit/40c64ffbda754084b5d483332c1d72f2951d14f2))
* pass command as single -p argument to claude CLI ([4a36d87](https://github.com/fjpulidop/specrails-core/commit/4a36d870e5e6b59aea76dc3030697d6137e09bc4))
* persist display text from structured events as log entries in DB ([eaa8770](https://github.com/fjpulidop/specrails-core/commit/eaa87702a0204f21a716508e221944434bdf6296))
* prompt for target repo when installer runs from source ([b97bc48](https://github.com/fjpulidop/specrails-core/commit/b97bc4819d0ac94ce0e5839c1f7cc6876b55c59f))
* prompt for target repo when installer runs from specrails source ([#33](https://github.com/fjpulidop/specrails-core/issues/33)) ([165390e](https://github.com/fjpulidop/specrails-core/commit/165390ed7d26ddcb80ec1b8e41415575fcf3af29))
* remove Active Job section from DashboardPage home ([b06192b](https://github.com/fjpulidop/specrails-core/commit/b06192bbe5ffdd5ad20e6521631edd9ebb7d98db))
* remove duplicate log entries by only using 'log' messages for live streaming ([1976680](https://github.com/fjpulidop/specrails-core/commit/19766809a0bb3b1545ce114febe229a776d93638))
* remove local keyword outside functions and add test suite ([9294a42](https://github.com/fjpulidop/specrails-core/commit/9294a42a51c61a1d12f3746db211b7fad1ebfa90))
* remove npm ci from workflows — package has no dependencies ([32b65e4](https://github.com/fjpulidop/specrails-core/commit/32b65e47bece78c6870ad806db7f787b5cdb7a90))
* remove unused destructured vars from DashboardPage after ActiveJob removal ([140ed17](https://github.com/fjpulidop/specrails-core/commit/140ed171e1dfc44fe1adea1d27d37ddd469edd44))
* replace generic Activity icon with Dracula-styled specrails wordmark ([9046d19](https://github.com/fjpulidop/specrails-core/commit/9046d196d4e645903da739d1cb0b09ce379ef720))
* replace generic dark theme with authentic Dracula colors ([acc6cd8](https://github.com/fjpulidop/specrails-core/commit/acc6cd8d7d7660d8009adabceda9f6c3170eb4c6))
* replace specrails.dev link with Docs button pointing to /docs ([f3dfc38](https://github.com/fjpulidop/specrails-core/commit/f3dfc38be19c5fe913557b996675defa999a0eaa))
* replace ugly rotated CHAT text with centered Dracula-styled icon ([da29d54](https://github.com/fjpulidop/specrails-core/commit/da29d54362f332ff05245ef5e7f6b5b8626473d4))
* resolve slash commands by reading skill markdown and substituting \$ARGUMENTS ([17ab964](https://github.com/fjpulidop/specrails-core/commit/17ab96475098823b8ef7ed980763307a91ce0b7f))
* route /jobs/:id to JobDetailPage instead of DashboardPage ([6fec149](https://github.com/fjpulidop/specrails-core/commit/6fec149aa2e06d68916797042aa74175818033f9))
* setup wizard missing 5 commands from selection and generation ([176c8ad](https://github.com/fjpulidop/specrails-core/commit/176c8ad769fb9a5a5f3d364c7793c84a9709382e))
* stop closing issues at PR creation, rely on Closes #N on merge ([d945060](https://github.com/fjpulidop/specrails-core/commit/d945060fa055aa3d94d0d2c472c5c3fcad07e187))
* support curl-pipe installation (BASH_SOURCE unbound) ([8109f91](https://github.com/fjpulidop/specrails-core/commit/8109f91b23fd83117c188a1a7305b59ff7516de0))
* support curl-pipe installation by detecting BASH_SOURCE absence ([3471f09](https://github.com/fjpulidop/specrails-core/commit/3471f09bf9538e6037dad6c5ad70ed3290bb9eed))
* suppress raw JSON noise from user/system events in log viewer ([409c315](https://github.com/fjpulidop/specrails-core/commit/409c31545893f3df403bcd8eb0494d16adf97d71))
* toast uses glass-card style instead of Sonner's default black background ([0d85c4a](https://github.com/fjpulidop/specrails-core/commit/0d85c4ab3413ad979b62f474b3d70e8efedb897b))
* update remaining unprefixed /implement and /why refs in templates ([6495d4e](https://github.com/fjpulidop/specrails-core/commit/6495d4ecb2c67a439eba2e1292c94a647d8918ad))
* update.sh prompts/skills not tracked in manifest causing false "changed" reports ([24cdeff](https://github.com/fjpulidop/specrails-core/commit/24cdeff08d4a951150b5bf0c7f4a994d2327864d))
* update.sh skipped web-manager sync due to early version check exit ([c7854ac](https://github.com/fjpulidop/specrails-core/commit/c7854ac2c76fa6ed7ff26e370f21f919e8e17727))
* use content-aware checksums instead of version-only comparison ([f0c7826](https://github.com/fjpulidop/specrails-core/commit/f0c7826765598b465cf06995661f7dd95e55c146))
* use harmonious Dracula colors for status pie chart ([d67f616](https://github.com/fjpulidop/specrails-core/commit/d67f6163da307b0924703213c31dc8d6e2d9dd2d))
* use purple/pink/orange for DailyThroughput bar chart ([e4fb50b](https://github.com/fjpulidop/specrails-core/commit/e4fb50b6be5bacd1cc1830d177646cffecbb286f))
* use SharedWebSocket in JobDetailPage to prevent duplicate logs ([c2a8ff2](https://github.com/fjpulidop/specrails-core/commit/c2a8ff23bfbaf10d124e20b7d5ecb3446279eb0d))
* web-manager build script path and PostCSS parent conflict ([bba6a38](https://github.com/fjpulidop/specrails-core/commit/bba6a38e286a2f9ef9add6410f03485a7bba3295))
* widen RecentJobs column headers to prevent text overlap ([8d1b959](https://github.com/fjpulidop/specrails-core/commit/8d1b959ee0da0092b172c7ad7807ed4c27af6742))
