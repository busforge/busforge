# ETS coverage

How completely Busforge renders an ETS application program, what it does not support, and the rules
that keep the gaps visible instead of silent. The goal is parity with ETS for the device
configuration view.

This tracks the **engine's coverage of the ETS product format**. Whether a device is actually
programmed correctly is a different question, answered in [status.md](status.md).

## Guiding rule: never drop silently

Anything the engine cannot render must appear in the UI as an explicit "not supported yet" marker.
It is never omitted, and never rendered as an empty or misleading control. A missing parameter that
looks simply absent is worse than a clearly labelled gap: it hides drift (a changed value the user
cannot see) and it makes the change indicator lie. Two mechanisms enforce this:

- An unknown dynamic element becomes an `unsupported` node carrying the original tag, so it appears
  as a warning row in place.
- A parameter whose datapoint type the engine cannot edit keeps a visible row with a "not supported"
  badge and its raw stored value, instead of a blank control.

The change counter is an unfiltered symmetric difference of stored values against the programmed
baseline. It therefore counts changes the page might not be able to render, and that has already
surfaced a real gap. **Completeness of the view is a correctness property, not a UX nicety**: the
change indicator is only as trustworthy as the view is complete, and read-back inherits the same
limit, because it records drift only for the refs the view exposes.

## Dynamic element coverage

| Element | Status | Notes |
|---|---|---|
| `ParameterBlock` (heading from `Text` / `ParamRefId` / `Name`) | full | including item-less collector blocks, which render as an empty navigable section |
| `ParameterBlock` with `Layout="Grid"` / `"Table"` | full | `<Rows>`/`<Columns>` geometry with per-item `Cell="row,col"`; an unreadable geometry is surfaced rather than swallowed. A column no item occupies (and, in a `Table`, no caption names) is left out; the `Width` percentages of the columns shown set their widths, and where they add up to more than 100 % (as authored in OpenKNX calibration grids) their proportions. No column is narrower than its content: a label breaks only between words, a control keeps the width its value needs, and a grid wider than its card scrolls in its own box. Identical separators in one cell (two active `choose` branches) show once, as ETS draws a cell's items on top of each other |
| `ParameterRefRef` / `ComObjectRefRef` | full | |
| `choose` / `when` / `default` (and the `test` grammar) | full | every test string in the real catalogue fixtures parses; a token outside the known grammar refuses (`PARAM_TEST_UNSUPPORTED`) instead of falling through to `default` |
| `ParameterSeparator` | full | rendered as heading, ruler or error by `UIHint` |
| `Module` instantiation | full | scope rewrite, text-argument substitution, com-object base numbering; arguments from the device's `0.xml`, or resolved from `<Allocators>` for a device placed from the catalog |
| `Repeat` | full | transparent container; expands through module instances |
| `Assign` / union | full | |
| `TextParameterRefId` substitution | partial | `{{0}}` and `{{0:default}}` in the texts of `Channel`, `ParameterBlock`, `ParameterSeparator`, `ParameterRef` and `ComObjectRef`/`ComObject`; not in a `SuffixText`, and with the open cases listed under [Text placeholders](#text-placeholders) |
| `ChannelIndependentBlock` | full | transparent container |
| `Channel` | full | heading shown as a navigable section, with `{{0}}` / `{{0:default}}` substitution |
| `Button` | parsed, inert | the scripted action is shown as a named element, not as an "unsupported" marker; it does nothing |
| Unknown or vendor element | surfaced | emitted as an `unsupported` marker, never dropped |

## Parameter type coverage

| Type | Status | Notes |
|---|---|---|
| `TypeRestriction` (enumeration) | full | dropdown, options ordered by `DisplayOrder` |
| `TypeNumber` | full | number input; `Increment` becomes the spinner step, `UIHint="Slider"` renders a bounded range slider, `UIHint="CheckBox"` on the range 0..1 a checkbox (ticked is 1, unticked 0, as ETS stores them); a `CheckBox` on any other range stays a number input, because its range names no ticked and unticked value, and a value outside 0..1 shows as no value of the parameter, never as a box state. These two are the only `UIHint` values on a `TypeNumber` in the catalogues Busforge is tested against |
| `TypeFloat` | full | decimal input; the codec takes its width from `Encoding` (KNX 2-byte DPT-9, or IEEE-754 Single) and refuses an unknown width |
| `TypeText` | full | text input; the image writes its characters in the application's `TextParameterEncoding` (one byte per character where it declares none or `iso-8859-1`, UTF-8 for `utf-8`) and zero bytes to the end of the field (a value as long as the field without a zero), and refuses what no capture shows ([device-memory-model.md](device-memory-model.md#which-parameter-types-reach-the-image-at-all)) |
| `TypeTime` | plain and proven packed units | raw integer count for plain units (`Hours`, `Minutes`, `Seconds`, `HundredMilliseconds`, `TenMilliseconds`, `Milliseconds`), rendered as `hh:mm:ss` for `Seconds`, else number plus unit; 24-bit big-endian `PackedDaysHoursMinutesAndSeconds` (`0..86399` s) encodes and reads back as `[seconds, minutes, hours]`, and 24-bit big-endian `PackedMinutesSecondsAndMilliseconds` accepts only the ETS-shown `65535` ms (`00 FF FF`); every other packed value, unit, width, offset, or byte order refuses (`PARAM_TIME_UNSUPPORTED` / `PARAM_BYTE_ORDER_UNSUPPORTED`; [device-memory-model.md](device-memory-model.md#which-parameter-types-reach-the-image-at-all)) |
| `TypeIPAddress` | full | validated dotted quad, 4-byte codec |
| `TypeColor` (RGB) | full on System B (bytes pinned to ETS's captures, not yet written by Busforge onto a device), edit only elsewhere | native colour picker, stores `#RRGGBB` in the project; on a relative segment (System B) the image writes and the read-back reads its red, green and blue bytes, as ETS's downloads write them; on a System 7 device programming a colour in use is refused, no capture shows one there ([device-memory-model.md](device-memory-model.md#which-parameter-types-reach-the-image-at-all)) |
| `TypeNone` (named) | full | display-only caption, rendered read-only; a nameless one is a pure layout spacer and is dropped |
| `TypeRestriction` `Base="BinaryValue"` | not editable | badge; the image writes the bytes of the enumeration its value names (`Access="None"` object-link tables of the Theben MIX 2) |
| `TypeRawData` | not editable; encoded on System B | badge; on a System B relative segment (LSM 4, big-endian, bit offset 0), active values encode and read back as a 4-byte big-endian payload length followed by the decoded base64 bytes (`4 + payload.length` bytes, without padding trailing bytes); malformed base64 or lengths over `MaxSize` refuse (`PARAM_VALUE_OUT_OF_RANGE`), little-endian refuses (`PARAM_BYTE_ORDER_UNSUPPORTED`), non-zero bit offsets, invalid `MaxSize`, `CustomerAdjustable="true"` on parameter/structural flash, and unencoded writes on absolute segments (System 7 / System 1) or non-LSM-4 segments (changed, away from default, or never-programmed) refuse (`PARAM_RAW_DATA_UNSUPPORTED`), and hidden defaults differing from the template refuse (`PARAM_HIDDEN_UNSUPPORTED`; [device-memory-model.md](device-memory-model.md#which-parameter-types-reach-the-image-at-all)) |
| `TypeColor` (HSV and any other space) | not supported | badge; an sRGB picker would mis-encode a non-sRGB register, and programming one in use is refused (`PARAM_COLOR_UNSUPPORTED`): no capture shows its bytes |
| `TypePicture` | full | display only: the image alone across its row, aligned by `HorizontalAlignment`, as ETS shows it. The file comes from the product's baggage (`M-XXXX/Baggages.xml` and `Baggages/`) in the imported `.knxproj` or `.knxprod` and is kept with the catalogue; where the catalogue holds no file (a plain manufacturer XML carries none) the row says the image is not in the catalogue |

## Attributes and layout semantics

Unknown *elements* and uneditable *types* are surfaced in the UI. *Attributes* are the quieter
class: an attribute the parser does not read changes what is shown, in what order, or whether it is
shown at all, with nothing on screen to say so. The inventory below was taken against the real
catalogue fixtures and is the parity backlog.

Read and honoured:

| Where | Attribute / semantic | Effect |
|---|---|---|
| `ParameterRef` (block heading) | `DisplayOrder` | blocks are ordered by it, not by document order |
| `Enumeration` | `DisplayOrder` | dropdown options in ETS order |
| `ParameterRefRef` | `IndentLevel` | rows are nested; per-row `DisplayOrder` is a no-op because within a block document order already equals it |
| `Channel` | `Text` / `Number` / `TextParameterRefId` | channel sections become navigable groups with `{{0}}` / `{{0:default}}` substituted |
| `ParameterBlock`, `ParameterSeparator`, `ParameterRef`, `ComObjectRef`, `ComObject` | `TextParameterRefId` | `{{0}}` / `{{0:default}}` substituted, see [Text placeholders](#text-placeholders) |
| `ParameterRef` | `Text`, `SuffixText` | shown instead of its `Parameter`'s, as the parameter's label and unit and as the heading of a block named by `ParamRefId`; see [Parameter labels](#parameter-labels) |
| `ParameterBlock` | `Access="None"` / `"Read"` | a hidden block is not rendered, but its `Assign` side effects still gate later conditions |
| `ParameterBlock` | `Inline="true"` | the block is part of its parent's page: its rows stand where it is authored among the parent's rows, it has no entry in the section index, and its heading comes from its `Text` or the parameter its `ParamRefId` names (none without either, never its `Name`); inside a `Grid`/`Table` block it follows the grid, whose cells share one geometry |
| `ComObject` | `ReadOnInitFlag` | the sixth flag, alongside C/R/W/T/U |
| `Parameter` | `InitialValue` | a device placed in Busforge, or given another product, starts a text parameter at its translation into the client's language; other forms refuse the placement where they reach the device ([device-memory-model.md](device-memory-model.md#which-parameter-types-reach-the-image-at-all)) |
| `Parameter` | `BaseValue` | inside a `ModuleDef`, adds the module instance's numeric `Argument` value to the parameter's static `Value` (`ParameterRef/@Value` over `Parameter/@Value`) for `<choose>` evaluation, UI values/defaults, `<Assign>`, `<ParameterCalculation>`, and memory encoding; a missing or non-integer argument or static value refuses (`MODULE_ARG_UNRESOLVED`) |
| `Options` | `TextParameterEncoding` | the bytes of a text parameter's characters beyond ASCII |
| `TypeNumber` | `Increment`, `UIHint="Slider"`, `UIHint="CheckBox"` | spinner step, slider and checkbox |
| `Parameter` | `LegacyPatchAlways` | parsed; the parameter is built and owned like any other, because ETS always writes its value over the `<Data>` byte (see [findings.md](findings.md) §8) |
| `ParameterBlock` (item-less) | self-closing collector blocks | a reached childless header renders as an empty navigable section; headers inside an inactive `choose` branch stay hidden |

Not read, with the reason:

| Where | Attribute | Why it is still open |
|---|---|---|
| `ParameterBlock` | `ShowInComObjectTree` | a com-object grouping signal; the com-object list is flat today |

Safe to ignore: `InternalDescription`, `Tag`, `DefaultUnionParameter`, `Icon`,
`SecurityRequired`, plugin validation, and the sub-attributes of types that are unsupported anyway.

**Keep this inventory current.** It is maintained by hand. The mechanism that would make it
self-checking is a re-runnable audit: a script that, given a project's application XMLs, lists the
attributes present in the data but never read. That script does not exist
([roadmap.md](roadmap.md)). Until it does, a newly ignored attribute is found only by review, not
automatically, and the risk this table is meant to remove stays open.

## Parameter labels

A parameter row is labelled by its `ParameterRef`'s own `Text` where the ref declares one, else by
its `Parameter`'s; its unit is the ref's `SuffixText`, else the `Parameter`'s. Each is translated
under the element it comes from, so a ref's text takes the ref's translation, and the ref's
default-language text where the view's language has none. Leading spaces in
either text indent the row, as on a `Parameter`. The ref's `TextParameterRefId` feeds the
placeholder in its text: the OpenKNX RaumController labels a 1-Wire group `{{0:Gruppe 1}}`, which
reads `Gruppe 1` until the group's name is filled in. A block headed by a parameter (`ParamRefId`)
takes the same text; a ref without a `TextParameterRefId` of its own is fed by the block's. Module
arguments in a ref's text and suffix are substituted, a placeholder in a suffix is not.

An empty `SuffixText` clears the `Parameter`'s unit: the RaumController clears a temperature unit
this way on refs that do not hold a temperature. An empty `Text` keeps the `Parameter`'s label.

Not proven against ETS, because no ETS view of the case was compared: whether ETS shows an empty
`Text` as a row without a label instead (some Theben catalogues author it on visible rows); which
`TextParameterRefId` feeds a block heading taken from a ref when both the ref and the block name one
(no catalogue in the corpus does); and that a ref without a `Text` of its own
but with a translation of one (some catalogues carry these) takes its `Parameter`'s translated
text, falling back to the ref's translation only while the `Parameter`'s text is empty.

## Text placeholders

An element with a `TextParameterRefId` may name that parameter's value in its text:

| Placeholder | Shown |
|---|---|
| `{{0}}` | the parameter's value (empty while it is empty) |
| `{{0:default}}` | the parameter's value, or `default` verbatim while the value is empty |

The value is the device's own, else the `ParameterRef`'s, else the `Parameter`'s default. Module
arguments are substituted first, so a default may carry one (`{{0:Button {{ChNo}}}}`). For example
`Gerät 1: {{0: ...}}` reads `Gerät 1:  ...` until the device's name parameter is filled in, then
`Gerät 1: Keller`. A `Channel` without a `TextParameterRefId` feeds its `Number`, and without
either an empty value; on any other element a placeholder that nothing feeds stays visible as
written, and so does one whose default still holds a module argument that could not be resolved.
Com-objects outside module instances that the configuration view does not reach (a hidden object
linked to a group address) are named the same way, from the device's values.

Not proven against ETS, because no catalogue in the corpus shows the case and no ETS view of it was
compared: whether a value of only spaces counts as empty (Busforge shows it), what ETS shows for a
placeholder no `TextParameterRefId` feeds, and whether an enumeration parameter feeds its raw value
(Busforge's) or its display text. Every catalogue in the corpus feeds placeholders from text parameters.

## One model, two projections

The deep failure mode behind this whole page is structural: **a device can be parsed twice**, once
for the UI and once for the bytes, and the two drift. A feature added to the view then silently
leaves the image builder behind, and the device is programmed with something other than what was on
screen.

Busforge has one parser. `parseAppConfig` reads the memory layout (parameter offsets, segments) in
the same pass as the visibility and localisation data, tagging each entry's provenance (module
definition, union). The image side is not a parser but a thin projection, `toAppModel`, which drops
the module-definition and union entries. The configuration view is the visibility-filtered,
localised projection; the image is the byte projection; both read one model.

Three things hold that together:

1. **Divergence cannot ship silently.** The view surfaces every unknown element and uneditable type
   as a visible marker, and the flash path refuses to program when the stored configuration contains
   parameters the image builder cannot place (`unmappedParamRefs`). A mismatch is always either
   visible or blocked.
2. **Per-instance memory offsets are resolved**, not approximated: a module instance's offset is the
   module definition's static offset plus the instance's value of the `Memory@BaseOffset` argument,
   taken from the device's `0.xml` on import and re-derived from `<Allocators>` for a device placed
   from the catalog. Module instances are byte-placed in both image codecs.
3. **The check locks the invariant.** Per real catalogue fixture, every editable ref the
   configuration view exposes must be placeable by the image builder. The fixtures are in the
   [private corpus](testing.md#the-private-corpus), so public CI skips this lock. This is a **coverage** assertion, not set
   equality: the image is a deliberate superset (`Access="None"` internal parameters, union members,
   the bytes of branches the view never shows), so equality would be wrong. The round trip is locked
   the same way, per fixture: the codec must be its own inverse on the real model wiring, so the
   build and the read-back of the flash-verify path agree. Directional correctness (bit order, DPT
   vectors) is pinned separately, and neither substitutes for the hardware byte-match.

## Notes

- **Mask versions do not select the configuration view, and they do not select the image path
  either.** The image path is chosen by the application's segment structure (`RelativeSegment` vs
  `AbsoluteSegment`), which is why a low mask number can still use the absolute path. Device
  classification is [device-support.md](device-support.md).
- The configuration language follows the UI language, mapped to the nearest catalogue language
  (exact match, then primary subtag, then the catalogue's base text).
- Remaining parity work is listed in [roadmap.md](roadmap.md).
