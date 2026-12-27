# Shapes: placement, leases and loaded shapes

Most shapes a client knows about are the shapes of the active location, but shapes can also be loaded from other
locations (e.g. a character sheet for a character on another map). This document describes how that works.

## Terms

- **GlobalId**: the shape's uuid, shared with the server and other clients.
- **LocalId**: a small number that only exists on this client, used by all systems to store shape data.
- **Known**: a LocalId with a shape instance (`knownId`).
- **Placed**: a known shape that is on a layer of the active location (`isPlaced`). A shape that is known but not placed
  is _loaded_: its data is available, but it's not on the map.
- **Lease**: a claim on a shape by its GlobalId (`loadShape` in `loaded.ts`). While a lease is held, the shape stays
  known with the same LocalId, wherever the shape is.

## Ids (`game/id.ts`)

- `idMap` maps LocalIds to shape instances, `uuids` maps LocalIds to GlobalIds and `localIds` is the reverse map,
  so looking up a LocalId by GlobalId is constant time.
- `reserveLocalId` gives a GlobalId a LocalId before the shape instance exists, `generateLocalId` takes over a reserved
  id when the instance is created.
- `unloadToReservation` drops the instance but keeps the id reserved, so a new instance of the same shape gets the same
  LocalId. It's only used when a shape has to be rebuilt (its type changed).
- `addLease` / `removeLease` count the leases on an id. `clearIds(keep)` keeps the given ids, including their instances.

## Loading a shape (`loaded.ts`)

`loadShape(globalId)`:

1. Subscribes to the shape on the server (`Shape.Subscribe`), before fetching, so no update is missed in between.
2. Uses the shape as is if it's already known (e.g. it's placed in the active location).
3. Otherwise fetches it (`Shape.Get`) and instantiates it without placing it.
4. Returns a `ShapeLease` with the LocalId and a state: `placed`, `unplaced` or `invalid`.

Concurrent loads of the same shape share the subscription and the fetch.

- **State changes** are reported through `onStateChange`, after the current operation is done (a microtask), so a shape
  that is removed and added again (e.g. a layer move) is not reported.
- **Invalidation**: the server sends `Shape.Unavailable` when the shape is deleted or no longer accessible. All leases
  become `invalid` and an unplaced shape is dropped. A placed shape stays on the map, it's removed as usual.
- **Release**: the lease is `invalid` for its holder right away, but the shape stays loaded and subscribed for a minute,
  so that loading it again soon after (e.g. reopening a sheet) is instant. Loading it again in the meantime adds a lease
  of its own. Holders that use a shape often should keep their lease instead.
- **Reconnect**: subscriptions are tied to the connection, so they're renewed and unplaced shapes are fetched again,
  as updates can have been missed.

## Placement

A shape is placed by adding it to a layer (`layer.addShape`), which runs the `place` hook of the systems.

When the location's shape data contains a shape that is already loaded (`instantiateCompactForm` in
`transformations.ts`), the existing instance is updated in place with the new data instead of creating a new one:

1. `updateFromCompact` applies the core data (`fromCompact`) and the position (including line and polygon points).
2. `unloadFromSystems` clears the shape's system data, keeping reactive state that's in use (see `unload` below).
3. The systems import the new data, the shape is added to its layer, and the late imports run.

The same happens for `Shape.Refresh` (updated data for an unplaced shape) and `Shape.Set` (the server replacing a shape).
Updating in place, rather than only placing the shape, means updates that were missed while it was loaded are fixed.

Removing a leased shape from its layer (`layer.removeShape` with `dropShapeId`) takes it off the map instead of dropping
it (`unplaceShape`): the layer state is cleared (`unsetLayer`) and the `unplace` hook of the systems runs.

## Location changes (`game/clear.ts`)

Leased shapes survive a location change as they are:

1. `unplaceLeasedShapes` takes the placed leased shapes off the map (their dependent shapes, e.g. note icons, are dropped).
2. `clearSystems(reason, kept)` clears all systems, keeping the data of the leased shapes.
3. `clearIds(kept)` clears all ids, keeping the leased shapes' ids and instances.

When the new location contains one of the kept shapes, it's updated in place as described above.

## System hooks (`core/systems/models.ts`)

Shape systems store their data by LocalId and get these hooks:

- `clear(reason, kept)`: clear all data, except for the kept shapes (`clearExcept` helps with this).
  `test/game/systems/clear.test.ts` checks this for every shape system, a new system needs sample data there.
- `drop(id)`: the shape is gone, remove all its data.
- `unload(id)`: the shape's data is replaced right after, with the same LocalId. Reactive state that's in use (e.g. by
  an open dialog) should be kept and filled again on import. Defaults to `drop`.
- `place(id)` / `unplace(id)`: the shape is added to / taken off the map while staying known. Use these for state that
  only exists for placed shapes (e.g. owned tokens, vision sources, initiative links, note links).
  A shape that is dropped is not unplaced first.

## Server

- `Shape.Subscribe` / `Shape.Unsubscribe`: subscribing requires being able to get the shape (`can_get_shape`):
  the DM, or edit access to the shape (or view access to the asset of a template).
- Updates of a shape are sent to its location and its subscribers (`get_shape_rooms`), or per client where the data
  differs per client (`get_shape_sids`).
- Subscribers outside the shape's location get `Shape.Refresh` with the full shape when its access changes or when it's
  moved to another location.

## Mods

Mods use leases through `api.shapes` (see `mods/shapes.ts`): `load` returns a `ShapeHandle`, `use` follows a GlobalId
reactively and releases the previous handle. Handles that are still held are released when the mod is unloaded.
