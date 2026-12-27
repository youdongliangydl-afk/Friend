# Freefall native adapter

[Freefall](https://github.com/walidboulanouar/freefall/tree/9c899c04a16f013cac4e5ec325580dcf4c4253e4/app/Sources) 0.3.1, upstream revision 9c899c04a16f013cac4e5ec325580dcf4c4253e4, MIT. The original copyright and license are in LICENSE.txt and distributed as Freefall-LICENSE.txt.

- FreefallCore/Mapping.swift is unchanged. FreefallCore/Commands.swift and EventPlan.swift are restricted to single input values. No command parser, clipboard, held input across calls or arbitrary app launching.
- FreefallClient/EventPoster.swift supplies event construction and posting. Friend routes each event through its signed helper, per-request marker, focus and input guards. Keyboard events target the original process. Pointer events pass through the guarded session poster. Cancellation can release a held button or key only to the original PID.
- Drive.swift is the Friend adapter. Keys.swift and InputTap.swift retain the earlier v0.3.1 adaptations. Friend supplies the host consent, app/window binding and permission checks. No Freefall server, additional microphone, model or remote screenshot transport runs here.

For the offline regression, run node --import tsx --test test/freefall*.test.ts on a Mac with Swift. Its native sink records events in a synthetic window model and never posts them to the OS.
