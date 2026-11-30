# How Busforge verifies what it flashes

Flashing writes bytes into a real KNX device's memory. Wrong bytes mean a misconfigured
device. That is recoverable (re-flash, or ETS as the last resort), but it is exactly the
outcome nobody wants. This document is the honest account of **how we know the bytes are
right**, and, just as important, **where we only know they are stable**.

Per-device and per-capability results live in **[status.md](status.md)**. This page describes
the mechanisms and their limits.

![Verification model](verification.svg)

## What a `.knxproj` actually contains

A project file does **not** store the bytes that get flashed. It stores the **ingredients**,
and the image is **computed** from them on demand:

| In the file | What it is | Where |
| --- | --- | --- |
| Application program | the manufacturer's parameter definitions, memory **layout** (which parameter sits at which byte and bit), and the default segment image (base64) | `M-XXXX/..._A-....xml`, plaintext in the outer zip |
| Project instance data | the parameter **values**, device addresses, group addresses | `0.xml`, WinZip-AES (ETS 6) or ZipCrypto (ETS 4 and 5) encrypted |

The flashed image is `layout + defaults + your values -> build -> bytes`. ETS computes it
this way, Busforge computes it this way. No project stores an image to flash from, so a download
always flashes a **freshly computed** image. What ETS does keep, for some applications, is its own
record of the bytes it loaded last ([below](#etss-download-record)): a reference to compare
against, never an input.

## Three independent checks

Correctness and regression safety come from three separate sources. They cover different
things and must not be confused.

### 1. Hardware byte-match (ground truth)

Build the image from project data, read the **actual device memory** over the bus, compare
byte for byte. This is the only check that proves our bytes equal what the real hardware
(and therefore ETS) expects. It is the strongest evidence and covers the fewest devices,
because it needs the physical device on the bus.

It comes in two strengths, and both are honest hardware evidence:

- an **owned-byte read-back match**: build the image, read the device's memory, compare the
  bytes Busforge owns (`tools/verify-images.ts`);
- a **full flash round-trip**: apply a real change over the bus and restore it, byte-checked
  each way.

A read-back records a device value as the programmed baseline only for the parameters the
**device's** configuration shows. Visibility follows parameter values (a sensor type set to "none"
hides that sensor's settings), so relevance taken from the project alone skipped exactly the
settings a device has and its project lacks: after "revert to the device", a flash would have reset
them without any visible change (13 bytes on an OpenKNX RaumController). The
read-back therefore overlays the device's values for every parameter active in the image (hidden
Merker included) on the project and recomputes until the active set is stable, then records drift
for what the project's or the device's configuration shows. It refuses (`READBACK_UNSTABLE`) if the
set never settles.

A parameter only the **device's** configuration activates is not compared with the project's image:
for a parameter the project's configuration hides, that image holds what a download writes for it
(on System 7 and System 1 the segment's `<Data>` template, on System B its default or nothing), not
a value of the project's. So the read-back compares by where the parameter is active:

| Active under | Compared with | Recorded where they differ |
|---|---|---|
| the project's configuration, or neither | the project's image (System B: an inactive parameter the image writes at its default although the project holds another value is recorded with the device's value either way) | the device's value |
| the device's configuration only | the value the project resolves it to under the device's configuration (its own value, else its default there), in the form the image gives it | the device's value; also where no value resolves |

A device byte that equals the template is therefore no proof of the project's value: a parameter
hidden in the project and active on the device, whose default differs from its template byte, is
recorded with the device's value. On the Theben Meteodata 140 S in service, a project taken over from
one read writes the unit's own bytes but for its download marker, and a second read finds nothing new
(`packages/product/test/readstate.test.ts`).

Links follow the same rule. A device stores each association by com-object number, and a number
names a com-object only under a configuration: parameters choose which objects exist, and on a
module device each module instance shifts its objects. The read-back resolves the numbers through
the configuration the same read converged on (the project's values with the device's own value for
every parameter active in its image; parameters without a memory offset keep the project's value,
since the device cannot show them). Where the project's configuration places the same object at
that number, the project's ref variant keeps the link, so a link both sides hold is not drift.

- A link the device holds enters the baseline even where the project has none.
- A project link the device does not hold shows as drift, but only on an object the device's
  configuration places; a link on an object it hides is unobservable and stays.
- A device link counts as a gap (`linkGaps`) when no configuration places its number (a module
  template object has no number of its own until an instance shifts it), when it sits on an
  object the project's configuration does not show (it enters the baseline, but the device page
  cannot display it), or when a module device was read without its parameters.

While the last read left gaps, a group-address flash is refused (`LINK_BASELINE_INCOMPLETE`): it
writes the tables whole and would overwrite links nobody has seen. The device page names the count.
A verified group-address flash or full download sets it to zero, since the device then holds exactly
the project's links, and base rows for links it no longer holds are dropped. A device holding a link
baseline from before this check carries `-1` (not counted) and is refused until it is read back.

What this is proven on: tests over real application programs (MDT BE-02001.02 and Jung 400021SE as
module devices, M-0081 for ref variants), and a one-off manual replay (not kept as a test) of the
links read from an OpenKNX RaumController, where a "revert to the device" followed by a
group-address flash would write exactly the links the device holds. On that device the revert
was then shown on hardware: the dry run reported `unchanged`, and a link added and removed again
were each `verified` ([status.md](status.md)).

Ownership is per bit: a sub-byte parameter owns only its own bits of the byte it shares, so a
parameter flash carries the byte's other bits over from the device and the read-back compares
only the owned ones ([findings.md](findings.md) §12). When a union switches branch, the other bits
of a shared byte therefore keep the device's value, as unowned whole bytes always did. The full
download writes every byte a parameter touches and checks the whole segment: by the CRCs the device
reports over its regions where they match the image exactly, else by reading it back
([load-procedures.md](load-procedures.md#full-download-coverage)). In a read-back only owned bits are compared, because the
unowned ones are not under our authority: an
ETS-computed object-link table or an unused erased-flash region is carried over from the
device rather than proven (see [device-memory-model.md](device-memory-model.md)). A narrower
mask still, `verify`, excludes device-internal markers the firmware re-stamps on every
download, because asserting those would fail every successful flash.

**It proves the bytes are RIGHT. It does not prove they are SAVED.** A device can hold the bytes
for the read-back and still come back factory-fresh after a restart:

> A System B device (thelsing/knx) does not persist its configuration when it is told the
> load is complete. `LdCtrlLoadCompleted` only flushes a buffer. The flash metadata (the four
> load states, the table addresses, the individual address, everything it validates on the
> next boot) is written from exactly one place reachable over the bus: on receiving
> **`A_Restart`**.
>
> Before that restart, every available check reads **RAM**. All four load states read LOADED,
> all three tables read back byte-identical, and the device's own CRC over the parameter
> segment matches ours, on a device that has not written one byte to flash and will come back
> factory-fresh at the next power cut. Every one of those checks is *honest*; they are simply
> answering a different question than the one being asked.

So a byte-match is ground truth for **the image**, not for **the download**. Persistence is
proven by the restart itself, and `KnxDevice.restart()` therefore does not assume the reboot
happened: it requires the device to have stopped answering on the connection it just
acknowledged on. A device that keeps answering did not reboot and did not save, and that is a
`RESTART_IGNORED` failure. See [load-procedures.md](load-procedures.md).

### 2. Spec conformance (the codec math)

The encoding primitives are tested against KNX reference vectors and known encodings,
independent of any device: DPT-9 float (`21.0 -> 0x0C1A`, `-0.01 -> 0x87FF`, and
`1000 -> 0x361A`, `20.51 -> 0x0C02`, `-20.53 -> 0x8BFE` as ETS downloads wrote them), big-endian
integers, two's-complement sign, MSB-first bit-field placement
(`packages/product/test/codec.test.ts`, `image.test.ts`). This proves the codec arithmetic
regardless of which device uses it.

### 3. Stability (golden master and byte-identity through refactors)

`real-catalogue.test.ts` rebuilds the default image for every real application program in the
fixture set and compares a hash against a committed snapshot. Every refactor of the parser or
codec was additionally checked old-versus-new (the old code pulled from git history) to
confirm the bytes did not change.

> The golden test compares against **our own frozen output**, committed by us. It is a
> regression guard ("did we change something by accident?"), not a comparison against the
> device or against ETS. A green golden after a codec change means the change was
> behaviour-preserving, nothing more.

## The gap all three share: our image versus ETS

A read-back proves `device == our image`. It can never prove `our image == what ETS would
write`, because the device faithfully holds whatever it was given. A 32-bit float encoded as a
16-bit DPT-9, or a com-object table sized to the wrong maximum, passes every check above.

Closing it needs a different oracle: **an ETS download of the same device at the same
configuration, captured on the wire**. `tools/etsdiff.ts` is that check, and it is the gate for
the reference axis of [`evidence-contract.md`](evidence-contract.md). A float of the wrong width
shows in it as a divergence at that parameter's bytes.

What it compares:

- **ETS's side**: every `A_Memory_Write` (APCI 0x280) and `A_MemoryExtended_Write` (0x1FB) ETS sent
  to the device under test, replayed in capture order so a later write wins per byte. Writes to
  other devices are counted and ignored.
- **Busforge's side**: the full-download image, built by the planner the server's download runs
  (`DeviceProfile.planFullDownload`), so it refuses whatever the server would refuse. That covers
  both memory models Busforge downloads: System B (parameter segment, com-object table,
  association and address table) and System 7 (every absolute segment, including the MV-0705
  authored com-object table).
- **Per segment**: bytes ETS wrote, bytes compared, every divergence with its address, both values
  and the parameters the application declares at that byte. ETS bytes that fall in no Busforge
  segment, and Busforge bytes ETS never wrote, are listed. The only exclusion is a named rule
  printed with the bytes it covers (today one: the memory-mapped load-control register `0x0104`
  of MV-0700/0701, whose writes are load events, not memory).
- **The configuration** comes from a `.knxproj` (`--project`: parameters, module instances,
  links, as the import stores them) or, when there is no project, from the application program
  (`--app`, an `.xml`, `.xml.gz` or `.knxprod`) at its defaults plus whatever `--param` and
  `--link` state.

A pass needs every ETS-written byte compared and equal, no ETS byte outside Busforge's image and
every segment placed. Bytes only Busforge writes are named in the record as not covered: on the
MV-0705 address table, for example, ETS does not write the device's own address (bytes 1-2) and
Busforge does.

Worked case, the MDT BE-02001.02 (MV-0705, two captures in the [private corpus](testing.md#the-private-corpus), pinned by
`tools/etsdiff.test.ts`): every byte ETS wrote matches, in the address, association and
com-object tables and the parameter segment, at defaults and with one link. That includes the
debounce time, which carries `LegacyPatchAlways` and therefore belongs in the image
([findings.md](findings.md) §8).

Two rules for using it:

- **Compare in the same address frame.** A System B relative segment is written at the address
  the *device* assigns during allocation, so ETS's absolute write addresses sit at
  `segment base + offset` while our image is 0-based. Diffing the two frames directly makes
  every single write look divergent and suggests a root cause that does not exist. A
  100%-divergence result is a reason to suspect
  the harness, not the code: correlate for a constant offset before authoring a cause. The
  tool takes each System B segment's base from the device's own answer to ETS's
  `PID_TABLE_REFERENCE` read in the capture; `--seg-base=<lsm>:<n>` pins one. Without either, the
  parameter segment's base is inferred from the alignment of distinctive multi-byte runs, and a
  table segment is not compared, which fails the gate. ETS's allocation (PID 5) gives the size and
  fill it asked for, so a byte it allocated with a fill and never wrote is compared as that fill.
- **Test the competing hypothesis.** Before blaming a component, run the control: writing every
  union member's default instead of only the active branch, for example, *diverges* from ETS,
  which shows that the active-branch gate is exactly what ETS does.

Not covered yet: the property writes of a download (the program-id stamp, load events) are
listed but not compared; the System B table-segment placement from `PID_TABLE_REFERENCE` is
exercised only by synthetic frames, because no System B capture is kept in the repository; and
the project mode has no offline test against a real `.knxproj`. The durable form of this check
diffs the built image against a **live read-back**, resolving the segment base from the device
itself, so no capture is needed. That is not built yet.

### ETS's download record

ETS keeps a record of each download in the project it saves afterwards, on the device's
`DeviceInstance`: `LoadedImage` (the bytes it loaded, or a catalogue factory image seeded on insert
before ETS downloads the application) and `CheckSums` (the CRCs the device reported for them, or the
catalogue's factory CRCs). It is a second ETS oracle that needs no capture: Busforge's image for the
configuration the project stores is held against ETS's bytes offline, for every completely downloaded
device carrying a record whose full download Busforge supports (not-loaded and Busforge-refused
records are named explicitly in `tools/ets-records.test.ts`).

**Which devices carry one.** Every device whose application's load procedure names
`LdCtrlLoadImageProp`, once ETS has downloaded it, and only for the load-state machines 3 and 4
(the com-object table and the application). A product whose catalogue entry carries a factory image
(`Hardware2Program/@LoadedImage` and `@CheckSums`, such as the IPAS PowerBlock o16) also carries
that record on `DeviceInstance` before ETS downloads its application; the comparison excludes
devices whose `DeviceInstance/@ApplicationProgramLoaded` flag is false. In the test corpus: every
MV-07B0 application whose load procedure declares `LdCtrlLoadImageProp`, and the Gira Tastsensor 3
Komfort (MV-0705). The applications without `LdCtrlLoadImageProp` (including MV-07B0 applications
whose load procedure omits it, as well as MDT BE-02001.02 and BE-06001.02, ABB US/U 4.2, Theben
TheLuxa P300 and Meteodata 140 S, the Auro presence detector, the Steinel TruePresence, and the MDT
IP Interface Secure) carry none, also after a download.

**The layout**, little-endian throughout (`packages/project/src/loadedimage.ts`, which refuses every
kind, object, flag and mask value below that the corpus does not show, and any length that does not
add up to the attribute):

```
LoadedImage = base64(raw deflate(
  [u16 1][u16 1][u32 records]
  per record: [u32 kind][u16 object][u16 pid][u32 start][u32 length][u8 3][data: length][mask: length]))
    kind 12: object 3 or 4, pid 7; start is an offset into the segment the table reference points at
    kind 1:  object 0, pid 0; start is an absolute address (System 7 application segments)
    mask:    0xFF where ETS's image holds the byte, 0x00 where it holds none

CheckSums = base64([u16 1][u16 1][u32 1][u32 objects]
  per object: [u8 object][u32 regions], per region: [u8 flag][u16 crc])
```

**What the record holds.** The bytes of ETS's last download of that object, or the catalogue's
factory image (`Hardware2Program/@LoadedImage`) before ETS has downloaded the application. After a
full download a System B record covers the whole segment, the fill ETS did not write included. After
a parameter download it holds what that download wrote: on a Theben MIX 2, the 575 bytes of a partial
download are exactly the bytes its record marks. On the Gira, the 80 bytes of `AS-444E` no parameter
covers are masked out, as ETS leaves them unwritten
([load-procedures.md](load-procedures.md#which-bytes-ets-writes)). A record can also lack an object
that `CheckSums` still names: after a parameter download the Jung 400021SE, the Theben MIX 2 and the
OpenKNX RaumController, and the Theben DALI-Gateway, hold the application only. Their com-object
table is then not compared.

**What `CheckSums` holds.** For each region of the object's memory-control block (PID 27), the CRC the
device reported at the end of that download (or the factory CRC from `Hardware2Program/@CheckSums`
before the application is downloaded), in the device's own CRC convention: CRC-16/CCITT-FALSE
on the GVS AMMA, the augmented CRC-16/CCITT (`crc16Ccitt`) on the Jung 400021SE, the Theben MIX 2, the
MDT IP Router and the MEAN WELL KNX-40E. The test pins it on every record that covers its regions whole,
and on the GVS AMMA against ETS's PID 27 read in the capture of the download; ETS's PID 27 reads in the
captures of the Jung, three Theben MIX 2 and the Gira show the same values. The flag is 1
where the block reports the region with CRC control 00 and 0 where it reports 01 (the Jung's one-byte
second region, the Theben DALI-Gateway's com-object table). ETS reads PID 27 before its next download
and compares it with this record; where they differ its log says "Differential Image Stamp does not
match, falling back to partial download".

**What it proves.** The reference axis of [`evidence-contract.md`](evidence-contract.md), offline: on
every byte ETS marks, Busforge's image equals ETS's for that configuration. It proves nothing about
transfer, behaviour or persistence, and it holds only where the project still shows the configuration
of that download. So the comparison skips a device ETS marks as changed since or whose application ETS
never downloaded (a load flag cleared, see [findings.md](findings.md)), and names each one. Even with
every flag set the record can be older than the project: ETS does not always write an object again
when a link changes. On a GVS AMMA,
the record still held a com-object table from before an object was linked, with its communication
flag cleared, while ETS's own later download of the linked object sets it. Such a byte is a lead to
explain against a capture, never a reason to change what Busforge writes; the known ones are named
in the test.

Today the comparison agrees on every byte ETS marks, but for that one AMMA byte, for the GVS AMMA,
the Jung 400021SE, the Theben MIX 2 (HMG 6 T, JMG 4 T, RMG 8 T), the Theben DALI-Gateway, the MEAN
WELL KNX-40E, the OpenKNX RaumController and the Gira Tastsensor 3 Komfort, the latter in ETS's form
that leaves the application loaded. The MDT IP Router is named as not compared: Busforge refuses its
full download.

## Placement is not behaviour

A read-back verify is a **placement** proof. It says the device now holds the bytes we
intended. It says nothing about whether the device still works.

Two hardware cases make that concrete; both show only on the bus, not in a memory read-back:

- A group address linked by a flash that wrote only the address and association tables read
  back byte-perfect and was **functionally dead**, because the com-object table still carried
  `comm=0` for that object ([findings.md](findings.md) §7).
- A group-address flash on one System B stack left all three tables LOADED and byte-perfect
  while the **application program object** dropped to ERROR, so the device answered management
  fine and ran no application at all ([load-procedures.md](load-procedures.md)).

Both have a guard, and both are the reason the hardware smoke framework
([testing.md](testing.md)) asserts bus behaviour and not only bytes.

## What protects you when flashing an unverified device

Even for a device whose image has never been read back, the flash path does not fly blind:

On a memory-mapped System 7 mask (MV-0700/0701) a write is decided by a read of the unit before it
(as ETS writes these devices), and checked by a read after it. A unit that answers a memory read with
something other than what it stores would have a byte left out and still pass: both reads see the same
answer.

1. **Mask check.** Refuse if the device's application mask does not match the program (wrong
   device, or wrong application).
2. **Declared pre-flight.** Run the application's own `CompareProp` checks (hardware type,
   application id) before any write; a mismatch aborts.
3. **Backup.** A surgical flash reads and saves the current segment to disk before writing, so
   the previous bytes are recoverable. A full download does not: it rebuilds every byte from the
   project, and its pre-unload backup is opt-in and off by default
   ([load-procedures.md](load-procedures.md)).
4. **Dry run.** Show exactly which bytes would change before anything is written.
5. **Post-flash read-back verify.** Read the segment back and confirm it matches what was
   intended, over the owned-and-verifiable mask; never report success on a mismatch. The
   comparison is retried through a settle window, so a device still recovering from the
   closing restart cannot produce a false failure.

The one thing read-back verify **cannot** tell you is the gap named above: it confirms "the
device now holds the bytes we built", not "the bytes we built are what ETS would have built".

**Recommendation:** before trusting a flash on a new device type, run a read-back
byte-compare first, to promote it from "stability-pinned" to "hardware-verified".
Read-back-first is the safety philosophy the whole project is built on.

## Drift forensics: where does a byte come from?

When a device's memory does not match what Busforge builds, the byte-level diff is a
**question, not a verdict**. A mismatch can mean three very different things, and the only
way to tell them apart is to trace the byte back through the device definition: which
parameter maps here, is it active, and who owns this memory.

A byte that differs is one of:

1. **A real configuration difference** (device and project genuinely disagree).
2. **Stale-device drift** (the device was last flashed from a different project or version).
3. **Our bug** (we build the wrong value, or write a byte we should not own).

These look identical at the byte level. "The device has 0, we build 2" is equally consistent
with all three. Guessing picks one and ships it. Tracing tells you which.

![How a differing byte is classified](drift-forensics.svg)

### The procedure

Given a differing byte at offset `N` (device `X`, our build `Y`):

1. **Map the byte to its parameter(s).** A byte is bit-packed, so several parameters can share
   it. For every `ParameterRef` in the model, check whether its `offset .. offset + size`
   covers `N`, and list each with its `BitOffset`, size and human label. Now `N` reads as
   settings, not hex.
2. **Decode both sides per field.** Extract each sub-byte field from the device byte and from
   ours (MSB-first, `shift = 8 - bit - size`). Most fields usually agree, and the diff narrows
   to one or two. Name them.
3. **Classify each differing field by visibility and placement.** This is the crux:
   - **Active?** Is the ref in the visibility-resolved active set? If so our value is
     authoritative, and a mismatch is a real config change or a codec bug.
   - **`Access="None"` and computed?** Internal parameters whose value ETS calculates (the
     channel object-link tables, allocation counters). Not reproducible, not ours to write.
   - **Union member?** Overlapping memory; only the active branch is real.
   - **Inside an active module instance's memory region?** The subtle one. A channel
     configured as a module *occupies* the memory of the simple-channel variant. The
     top-level variant's parameters still parse and still have an offset here, but the memory
     belongs to the module. They are **displaced**.
4. **Reach a verdict per field.**
5. **Confirm against a clean reference, not a guess.** If you are unsure whether ETS writes an
   inactive parameter's default, do not theorize, measure it on a freshly ETS-flashed device.

### Worked example: the "drift" that was our bug

Two bytes on a Theben channel actuator differed after a build: device `0`, build `2`. The
flash would have written them. The UI showed no changed parameters. Drift, or bug?

**Map.** Both bytes decode, at bits 4-7, to the same parameter (a relay-channel cyclic-send
time), default `2`.

**Classify.** The parameter is inactive (the collective-feedback feature is off). The rule "a
visible-inactive parameter is owned at its default" (which is correct in general, see the
discriminator below) wrote `2`. But one more check changed the verdict: **both offsets fall
inside an active module instance's memory span**, one of them inside a blind-channel module.

**Verdict.** The channel is configured as a blind module. The relay-variant parameter is the
*displaced* variant: its memory belongs to the module, ETS never writes it, and the device
correctly holds `0`. Writing the displaced default would have corrupted the channel on flash.
**Our bug**, not drift. The fix excludes a non-module inactive parameter from ownership when
it lies inside an active module region; the clean reference device stayed at zero diffs and
the actuator dropped from two to zero.

### The discriminator: prove ETS's rule on a clean device

Step 3 hinges on one fact: **does ETS write an inactive parameter's default, or skip it?** Do
not assume. A freshly ETS-flashed device with no modules (a power supply) is a clean
reference. Measuring it: of 46 inactive but visible parameters whose default differs from the
segment `<Data>`, **46 of 46 hold their default on the device**. So ETS does write inactive
defaults, and "own visible-inactive parameters at their default" is right, *except* where the
memory is displaced by an active module. That single measured fact separated the correct rule
from the bug and kept the fix from regressing the clean device.

A clean reference device per behaviour is worth more than any amount of reasoning about what
ETS "probably" does.

### Why the owned-byte model stays

The displaced-parameter bug was a flaw in *computing* the owned set, not a reason to abandon
it. Two reasons it is permanent:

- **Some bytes are unreproducible by construction.** Channel devices store `Access="None"`
  object-link tables that ETS *computes* from the com-object and link allocation. Regenerating
  them would mean reimplementing ETS's allocator per device family, the brittle per-case path
  this project rejects. They can only be preserved, so a complete from-scratch image for such
  a device is impossible and a full-segment write would zero real configuration.
- **It is the read-back-verify philosophy applied to writing:** change only what you can
  prove, leave the rest exactly as the device holds it.

The bug actually validated the model. The boundary between "what we know" and "what we
preserve" is the whole game; that episode made the boundary more precise by adding a third
not-owned case. Every new one is found the same way: trace the byte.

### Tooling

The trace is a handful of small scripts over the parsed model, the resolved active set, the
module instances and a real device read-back. The reusable pieces:

- byte to covering parameters: iterate the model's refs, match `offset .. offset+size`.
- per-field decode: `shift = 8 - bitOffset - sizeInBit`, `(byte >> shift) & ((1<<size)-1)`.
- module spans: per `…_MI-…` instance, `[min(offset), max(offset+size-1)]`.
- the discriminator: decode every inactive-visible parameter on a clean device and compare it
  to its default and to the segment `<Data>` byte.

These are throwaway probes, not product code. Keep them next to the (gitignored) device
read-back corpus.

## Running the checks

```bash
# Stability across the real catalogue, part of `bun run check`:
bun test packages/product/test/real-catalogue.test.ts

# Regenerate the golden after an intentional, reviewed parser/codec change:
bun run packages/product/test/real-catalogue.gen.ts

# Hardware byte-match against a live device (check 1):
bun run tools/paramtest.ts <interface> <ia> <app-xml> <0.xml> <device-id>

# Our-image versus ETS, from a captured ETS full download (exit 0 = pass):
bun run tools/etsdiff.ts <ets-capture.log> --project=<file.knxproj> [--password=<pw>] [--ia=<a.l.d>] [--evidence=<out.json>]
# ... or without a project, at the application's defaults plus stated values:
bun run tools/etsdiff.ts <ets-capture.log> --app=<app.xml|.xml.gz|.knxprod> [--app-id=<M-XXXX_A-...>] --ia=<a.l.d> \
  [--product=<productRef>] [--param=<ParameterRefId>=<value>]... [--link=<objNum>:<ga>[,<ga>]]...
# e.g. the MDT worked case (passes: every byte ETS wrote matches):
# (<ia>, <ga-obj0> and <ga-obj6> are the device address and the group addresses of objects 0
# and 6 as ETS wrote them in that capture)
bun run tools/etsdiff.ts "$BUSFORGE_CORPUS/captures/mdt-be02001-ets-fulldownload-linked.log" \
  --app="$BUSFORGE_CORPUS/catalogue/M-0083_A-00B6-32-9642.xml.gz" --ia=<ia> --link=0:<ga-obj0>
# An ETS partial download: --partial compares what it wrote and records one reference per flash
# operation it touched (flashParams, flashLinks); a segment ETS left alone is not a gap.
# --evidence records the capture path as given, so name it relative to the corpus root. The kept
# records live in the corpus too; regenerate the bundle afterwards (tools/evidence-bundle.ts --write).
# For a device in an installation add --redact-addresses: the record then names each link's group
# addresses by their count (and, with --project, the device as "the device"); --param values stay as given.
repo=$PWD; (cd "$BUSFORGE_CORPUS" && bun run "$repo/tools/etsdiff.ts" captures/mdt-be02001-ets-partial-links.log \
  --app=catalogue/M-0083_A-00B6-32-9642.xml.gz --ia=<ia> --link=0:<ga-obj0> --link=6:<ga-obj6> --partial \
  --evidence=evidence/reference/mdt-be02001-partial-links.json)
```
