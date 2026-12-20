import { useEffect, useMemo, useState } from 'react';
import type {
  ArmyList,
  ChosenWargear,
  Datasheet,
  Enhancement,
  FactionData,
  PointsOption,
  Rules,
} from '../lib/types';
import { getBattleSize, validateList } from '../lib/rules';
import {
  buildListUnit,
  clampLoadout,
  closestBattleSize,
  datasheetMap,
  dateStamp,
  download,
  exportListText,
  intOf,
  migrateListIds,
  reconcileTiers,
  reconcileWargearAndEnhancementCosts,
  recentlyChangedUnits,
  uid as uid_,
} from '../lib/helpers';
import { loadFactionById } from '../lib/data';
import { SummaryBar } from '../components/SummaryBar';
import { ValidationBanner } from '../components/ValidationBanner';
import { RecentChangesBanner } from '../components/RecentChangesBanner';
import { Modal } from '../components/Modal';
import { BattleSizeFields } from '../components/BattleSizeFields';
import { DetachmentPicker } from './DetachmentPicker';
import { Roster } from './Roster';
import { Enhancements } from './Enhancements';
import { Allies, type AllyAddition } from './Allies';
import { BunkerMode } from './BunkerMode';
import { PrintView } from './PrintView';
import { SkeletonList } from '../components/Skeleton';

type Tab = 'detach' | 'roster' | 'enh' | 'allies' | 'bunker' | 'print';

export function Builder({
  initial,
  rules,
  onChange,
  onDuplicate,
}: {
  initial: ArmyList;
  rules: Rules;
  onChange: (l: ArmyList) => void;
  onDuplicate: (l: ArmyList) => void;
}) {
  const [list, setList] = useState<ArmyList>(initial);
  const [fd, setFd] = useState<FactionData | null>(null);
  const [tab, setTab] = useState<Tab>('detach');
  const [editingSettings, setEditingSettings] = useState(false);

  // Load the faction's full data (lazy, cached).
  useEffect(() => {
    let alive = true;
    loadFactionById(initial.factionId).then((d) => {
      if (!alive || !d) return;
      setFd(d);
      // Reconcile every stored cost for units already in a saved list against this (possibly
      // newer) datasheet/detachment data — base price, paid wargear, mandatory stock-weapon
      // costs (ds.default_wargear) and enhancement cost. Without this, a unit costed at
      // whatever was true the day it was added stays that way forever, silently drifting from
      // the game's actual current points as the data gets updated. Same reconciliation the
      // `update()` helper below re-applies after every edit, just also run once on load.
      const dsMap = datasheetMap(d);
      setList((stored) => {
        const prev = migrateListIds(stored, d);
        const withDefaults = prev.units.map((u) => {
          const ds = dsMap.get(u.datasheetId);
          return ds ? { ...u, wargearCosts: clampLoadout(u, ds) } : u;
        });
        const units = reconcileTiers(
          reconcileWargearAndEnhancementCosts(withDefaults, dsMap, d.detachments),
          dsMap,
        );
        return { ...prev, units };
      });
    });
    return () => {
      alive = false;
    };
  }, [initial.factionId]);

  // Bubbles every list change up (autosave + the header title/tab title, see App.onListChange)
  // AFTER the state update commits, not from inside the setList updater above/below — React
  // (rightly) flags a parent setState called synchronously from within a child's updater as
  // "updating a component while rendering a different component".
  useEffect(() => {
    onChange(list);
  }, [list, onChange]);

  const battleSize = getBattleSize(rules, list.battleSizeId);

  // Mutate helper: updates timestamp; the effect above bubbles the result up for autosave.
  function update(mut: (l: ArmyList) => ArmyList) {
    setList((prev) => {
      const mutated = mut(prev);
      // Re-apply pick-order pricing (2nd+/3rd+) and refresh every stored wargear/enhancement
      // cost after every change, so costs stay correct as copies are added/removed and never
      // drift from the currently-loaded data (see the load-time reconciliation above for why).
      const units = fd
        ? reconcileTiers(
            reconcileWargearAndEnhancementCosts(mutated.units, datasheetMap(fd), fd.detachments),
            datasheetMap(fd),
          )
        : mutated.units;
      return { ...mutated, units, updatedAt: Date.now() };
    });
  }

  const detachments = fd?.detachments ?? [];
  const sub = list.subFaction ?? '';
  // detachments offered in the picker: hide ones bound to a different Chapter
  const visibleDetachments = detachments.filter(
    (d) => !sub || !d.restricted_chapter || d.restricted_chapter === sub,
  );

  const result = useMemo(
    () => validateList(list, rules, detachments, fd ? datasheetMap(fd) : undefined),
    [list, rules, detachments, fd],
  );
  const recentChanges = useMemo(
    () => recentlyChangedUnits(list, fd?.faction.changelog),
    [list, fd],
  );

  if (!fd || !battleSize) {
    return <SkeletonList count={4} label="Loading faction…" />;
  }
  const faction = fd; // non-null past the guard, for use inside closures
  const bs = battleSize;

  // ---- actions ----
  function toggleDetachment(id: string) {
    update((l) => {
      const has = l.detachmentIds.includes(id);
      const detachmentIds = has
        ? l.detachmentIds.filter((x) => x !== id)
        : [...l.detachmentIds, id];
      // Selecting a Chapter-locked detachment binds the army to that Chapter, so the
      // unit list / other detachments stay coherent (Black Templars psyker exclusion, etc.).
      let subFaction = l.subFaction;
      if (!has) {
        const picked = fd?.detachments.find((d) => d.id === id);
        if (picked?.restricted_chapter && !subFaction) subFaction = picked.restricted_chapter;
      }
      // dropping a detachment clears enhancements it provided
      let units = l.units;
      if (has && fd) {
        const stillAvailable = new Set(
          fd.detachments
            .filter((d) => detachmentIds.includes(d.id))
            .flatMap((d) => d.enhancements.map((e) => e.name)),
        );
        units = l.units.map((u) =>
          u.enhancementName && !stillAvailable.has(u.enhancementName)
            ? { ...u, enhancementName: undefined, enhancementCost: undefined }
            : u,
        );
      }
      // the army disposition must belong to a chosen detachment; unset it if stale
      let disposition = l.disposition;
      if (disposition && fd) {
        const offered = new Set(
          fd.detachments.filter((d) => detachmentIds.includes(d.id)).map((d) => d.force_disposition),
        );
        if (!offered.has(disposition)) disposition = undefined;
      }
      return { ...l, detachmentIds, units, subFaction, disposition };
    });
  }

  // Name + battle size can only be picked once, in NewListWizard, with no way back to them —
  // this is that way back. Doesn't auto-correct anything a smaller battle size now makes
  // illegal (over points/DP/enhancements): same as toggling a detachment, that's left to the
  // validation banner to flag so the user fixes it deliberately.
  function updateListSettings(name: string, battleSizeId: string) {
    update((l) => ({ ...l, name: name.trim() || l.name, battleSizeId }));
  }

  function setDisposition(disposition: string) {
    update((l) => ({ ...l, disposition: disposition || undefined }));
  }

  function setVsDisposition(disposition: string) {
    update((l) => ({ ...l, vsDisposition: disposition || undefined }));
  }

  function addUnit(ds: Datasheet, tier: PointsOption, modelCount?: number) {
    update((l) => ({ ...l, units: [...l.units, buildListUnit(ds, tier, modelCount)] }));
  }

  function addAlly(a: AllyAddition) {
    update((l) => {
      const unit = {
        ...buildListUnit(a.ds, a.tier),
        isAlly: true,
        allyKeyword: a.allyKeyword,
      };
      return { ...l, units: [...l.units, unit] };
    });
  }

  function removeUnit(uid: string) {
    update((l) => ({
      ...l,
      // also detach any leaders that were joined to the removed unit
      units: l.units
        .filter((u) => u.uid !== uid)
        .map((u) => (u.attachedToUid === uid ? { ...u, attachedToUid: undefined } : u)),
    }));
  }

  // Attach a Character (leader/support) to a bodyguard unit, or detach when toUid is null.
  // A bodyguard can hold at most two Characters (one Leader + one Support).
  function attachUnit(uid: string, toUid: string | null) {
    update((l) => {
      if (toUid) {
        const occupants = l.units.filter((x) => x.uid !== uid && x.attachedToUid === toUid).length;
        if (occupants >= 2) return l;
      }
      return {
        ...l,
        units: l.units.map((u) => (u.uid === uid ? { ...u, attachedToUid: toUid ?? undefined } : u)),
      };
    });
  }

  function renameUnit(uid: string, customName: string) {
    update((l) => ({
      ...l,
      units: l.units.map((u) => (u.uid === uid ? { ...u, customName } : u)),
    }));
  }

  function duplicateUnit(uid: string) {
    update((l) => {
      const src = l.units.find((u) => u.uid === uid);
      if (!src) return l;
      // Clone the loadout (model count + paid wargear) but drop the per-army
      // singletons: Warlord and the enhancement (which is limited/unique).
      const copy = {
        ...src,
        uid: uid_(),
        warlord: false,
        enhancementName: undefined,
        enhancementCost: undefined,
        attachedToUid: undefined,
        wargearCosts: src.wargearCosts ? src.wargearCosts.map((w) => ({ ...w })) : undefined,
      };
      const idx = l.units.findIndex((u) => u.uid === uid);
      const units = [...l.units];
      units.splice(idx + 1, 0, copy); // insert right after the original
      return { ...l, units };
      // reconcileTiers (in update) re-prices both for the new pick-order positions.
    });
  }

  function setWarlord(uid: string) {
    update((l) => ({
      ...l,
      units: l.units.map((u) => ({ ...u, warlord: u.uid === uid })),
    }));
  }

  function setWargear(uid: string, wargear: ChosenWargear[]) {
    const dsMap = fd ? datasheetMap(fd) : null;
    update((l) => ({
      ...l,
      units: l.units.map((u) => {
        if (u.uid !== uid) return u;
        const next = { ...u, wargearCosts: wargear };
        const ds = dsMap?.get(u.datasheetId);
        // clampLoadout drops sub-model options when their model is removed (e.g. ATV gun).
        return ds ? { ...next, wargearCosts: clampLoadout(next, ds) } : next;
      }),
    }));
  }

  function setSubFaction(sub: string) {
    update((l) => {
      // drop chosen detachments that are bound to a different Chapter
      const keep = detachments
        .filter((d) => !sub || !d.restricted_chapter || d.restricted_chapter === sub)
        .map((d) => d.id);
      return { ...l, subFaction: sub, detachmentIds: l.detachmentIds.filter((id) => keep.includes(id)) };
    });
  }

  function setModelCount(uid: string, count: number) {
    const dsMap = fd ? datasheetMap(fd) : null;
    update((l) => ({
      ...l,
      units: l.units.map((u) => {
        if (u.uid !== uid) return u;
        const next = { ...u, modelCount: count };
        const ds = dsMap?.get(u.datasheetId);
        return ds ? { ...next, wargearCosts: clampLoadout(next, ds) } : next;
        // reconcileTiers (in update) re-prices to the bracket containing `count`.
      }),
    }));
  }

  function assignEnhancement(uid: string, enh: Enhancement) {
    update((l) => ({
      ...l,
      units: l.units.map((u) =>
        u.uid === uid
          ? {
              ...u,
              enhancementName: enh.name,
              enhancementCost: intOf(enh.cost),
            }
          : u,
      ),
    }));
  }

  function clearEnhancement(uid: string) {
    update((l) => ({
      ...l,
      units: l.units.map((u) =>
        u.uid === uid
          ? { ...u, enhancementName: undefined, enhancementCost: undefined }
          : u,
      ),
    }));
  }

  function exportText() {
    download(
      `${list.name.replace(/[^\w-]+/g, '_')}_${dateStamp()}.txt`,
      exportListText(
        list,
        faction,
        detachments,
        bs.name,
        result.totals.points,
        result.totals.pointsLimit,
      ),
      'text/plain',
    );
  }

  return (
    <div>
      <div className="no-print">
        <ValidationBanner result={result} />
        <RecentChangesBanner changes={recentChanges} />

        <div className="row mb" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          {(fd.faction.sub_factions?.length ?? 0) > 0 && (
            <>
              <span className="muted small">Chapter:</span>
              <select
                value={list.subFaction ?? ''}
                onChange={(e) => setSubFaction(e.target.value)}
              >
                <option value="">Any / Codex</option>
                {fd.faction.sub_factions!.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </>
          )}
          <div className="spacer" />
          <button className="ghost small" onClick={() => setEditingSettings(true)}>
            ✎ Edit list
          </button>
          <button className="ghost small" onClick={() => onDuplicate(list)}>
            ⧉ Duplicate list
          </button>
          <button className="ghost small" onClick={exportText}>
            ⤓ Export as text
          </button>
        </div>

        {editingSettings && (
          <ListSettingsModal
            list={list}
            rules={rules}
            onSave={(name, battleSizeId) => {
              updateListSettings(name, battleSizeId);
              setEditingSettings(false);
            }}
            onClose={() => setEditingSettings(false)}
          />
        )}

        <div className="tabs">
          <button
            className={tab === 'detach' ? 'active' : ''}
            onClick={() => setTab('detach')}
          >
            Detachments ({list.detachmentIds.length})
          </button>
          <button
            className={tab === 'roster' ? 'active' : ''}
            onClick={() => setTab('roster')}
          >
            Roster ({list.units.filter((u) => !u.isAlly).length})
          </button>
          <button
            className={tab === 'enh' ? 'active' : ''}
            onClick={() => setTab('enh')}
          >
            Enhancements
          </button>
          <button
            className={tab === 'allies' ? 'active' : ''}
            onClick={() => setTab('allies')}
          >
            Allies ({list.units.filter((u) => u.isAlly).length})
          </button>
          <button
            className={tab === 'bunker' ? 'active' : ''}
            onClick={() => setTab('bunker')}
          >
            🛡 In-game
          </button>
          <button
            className={tab === 'print' ? 'active' : ''}
            onClick={() => setTab('print')}
          >
            🖶 Print
          </button>
        </div>
      </div>

      {tab === 'detach' && (
        <DetachmentPicker
          list={list}
          detachments={visibleDetachments}
          dpBudget={intOf(battleSize.detachment_points)}
          onToggle={toggleDetachment}
        />
      )}
      {tab === 'roster' && (
        <Roster
          list={list}
          fd={fd}
          battleSize={battleSize}
          subFaction={sub}
          onAdd={addUnit}
          onRemove={removeUnit}
          onDuplicate={duplicateUnit}
          onSetWarlord={setWarlord}
          onSetWargear={setWargear}
          onSetModelCount={setModelCount}
          onAttach={attachUnit}
          onRename={renameUnit}
          detachments={detachments}
          onSetDisposition={setDisposition}
        />
      )}
      {tab === 'enh' && (
        <Enhancements
          list={list}
          fd={fd}
          detachments={detachments}
          enhancementLimit={result.totals.enhancementLimit}
          enhancementsUsed={result.totals.enhancementsUsed}
          onAssign={assignEnhancement}
          onClear={clearEnhancement}
        />
      )}
      {tab === 'allies' && (
        <Allies
          list={list}
          rules={rules}
          battleSize={battleSize}
          onAddAlly={addAlly}
          onRemove={removeUnit}
        />
      )}
      {tab === 'bunker' && (
        <BunkerMode list={list} fd={fd} rules={rules} onSetVsDisposition={setVsDisposition} />
      )}
      {tab === 'print' && (
        <PrintView
          list={list}
          fd={fd}
          detachments={detachments}
          battleSizeName={bs.name}
          pointsTotal={result.totals.points}
          pointsLimit={result.totals.pointsLimit}
        />
      )}

      <div className="no-print">
        <SummaryBar result={result} />
      </div>
    </div>
  );
}

// Name + battle size, editable after creation (NewListWizard only offers them once, at
// creation) — BattleSizeFields is the exact same component the wizard uses, so this can't
// drift from it (it was missing the "Max points" field entirely before this shared it).
function ListSettingsModal({
  list,
  rules,
  onSave,
  onClose,
}: {
  list: ArmyList;
  rules: Rules;
  onSave: (name: string, battleSizeId: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(list.name);
  const [battleSizeId, setBattleSizeId] = useState(list.battleSizeId);
  const [maxPoints, setMaxPoints] = useState(
    intOf(rules.battle_sizes.find((b) => b.id === list.battleSizeId)?.points ?? 0),
  );

  function onMaxPoints(v: number) {
    setMaxPoints(v);
    setBattleSizeId(closestBattleSize(rules, v));
  }
  function onBattleSize(id: string) {
    setBattleSizeId(id);
    const b = rules.battle_sizes.find((x) => x.id === id);
    if (b) setMaxPoints(intOf(b.points));
  }

  return (
    <Modal title="Edit list" onClose={onClose}>
      <label className="field-label">List name</label>
      <input value={name} onChange={(e) => setName(e.target.value)} className="mb" />

      <BattleSizeFields
        rules={rules}
        maxPoints={maxPoints}
        battleSizeId={battleSizeId}
        onMaxPoints={onMaxPoints}
        onBattleSize={onBattleSize}
      />

      <div className="row mt">
        <button className="ghost" onClick={onClose}>
          Cancel
        </button>
        <div className="spacer" />
        <button className="primary" onClick={() => onSave(name, battleSizeId)}>
          Save
        </button>
      </div>
    </Modal>
  );
}
