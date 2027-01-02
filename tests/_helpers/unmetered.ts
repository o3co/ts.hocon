// A lazy merge made outside a resolve, for the tests of the merge itself:
// nothing counts what it builds (§10.4).
import { type FieldMeter, Overlay } from '../../src/internal/resolver/merge.js'
import type { Obj } from '../../src/internal/resolver/values.js'

export const UNMETERED: FieldMeter = { room: () => {}, mergedField: () => {} }

export const overlayOf = (layers: Obj[]): Overlay => new Overlay(layers, UNMETERED)
