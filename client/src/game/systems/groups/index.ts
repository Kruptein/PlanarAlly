import type { ApiCoreShape, ApiGroup } from "../../../apiTypes";
import type { GlobalId, LocalId } from "../../../core/id";
import { map } from "../../../core/iter";
import { UI_SYNC } from "../../../core/models/types";
import { clearExcept, registerSystem } from "../../../core/systems";
import type { ShapeSystem, SystemClearReason, SystemInformMode } from "../../../core/systems/models";
import { uuidv4 } from "../../../core/utils";
import { getGlobalId, getShape } from "../../id";
import { propertiesSystem } from "../properties";

import {
    sendCreateGroup,
    sendGetGroupInfo,
    sendGroupJoin,
    sendGroupLeave,
    sendGroupUpdate,
    sendMemberBadgeUpdate,
    sendRemoveGroup,
} from "./emits";
import { type CREATION_ORDER_TYPES, groupToServer, type Group, CharacterSet, groupToClient } from "./models";
import { groupState } from "./state";

const { mutableReactive: $, mutable, readonly } = groupState;

class GroupSystem implements ShapeSystem<{ groupId: string | undefined; badge: number }> {
    // CORE

    clear(reason: SystemClearReason, kept: ReadonlySet<LocalId>): void {
        this.dropState();
        mutable.removedGroupCache.clear();
        clearExcept(mutable.shapeData, kept);
        if (reason !== "partial-loading") {
            // The groups of kept shapes are kept as well, as they're only loaded with a location
            const keptGroups = new Set<string>();
            for (const { groupId } of mutable.shapeData.values()) {
                if (groupId !== undefined) keptGroups.add(groupId);
            }
            clearExcept(mutable.groups, keptGroups);
            for (const group of mutable.groupMembers.values()) {
                clearExcept(group, kept);
            }
        }
    }

    drop(id: LocalId): void {
        mutable.shapeData.delete(id);
        if ($.activeId === id) {
            $.activeId = undefined;
            $.groupInfo = undefined;
        }
    }

    import(id: LocalId, data: { groupId: string | undefined; badge: number }, mode: SystemInformMode): void {
        if (data.groupId === undefined) return;

        if (!readonly.groups.has(data.groupId)) {
            const oldGroup = mutable.removedGroupCache.get(data.groupId);
            if (oldGroup) {
                this.addNewGroup(oldGroup, true);
            } else {
                // This can happen if e.g. a group is moved from DM to token layer
                // in this case, the group info can be missing as that is only loaded on location open
                // so we need to load it from the server
                // this will potentially be called multiple times if an entire group is moved
                // but for now we're ok with this
                void this.loadGroupInfo(data.groupId);
            }
        }
        // sync happens in the layerAdd already, so not necessary here
        this.addGroupMembers(data.groupId, [{ id, badge: mode === "load" ? data.badge : undefined }], false);
    }

    export(id: LocalId): { groupId: string | undefined; badge: number } {
        return mutable.shapeData.get(id) ?? { groupId: undefined, badge: 0 };
    }

    toServerShape(id: LocalId, shape: ApiCoreShape): void {
        const data = this.export(id);
        shape.group = data.groupId ?? null;
        shape.badge = data.badge;
    }

    fromServerShape(data: ApiCoreShape): { groupId: string | undefined; badge: number } {
        return { groupId: data.group ?? undefined, badge: data.badge };
    }

    async loadGroupInfo(groupId: string): Promise<void> {
        const group = await sendGetGroupInfo(groupId);
        if (group) {
            this.addNewGroup(groupToClient(group), false);
        }
    }

    // REACTIVE

    loadState(id: LocalId): void {
        $.activeId = id;
        $.groupInfo = undefined;

        const data = mutable.shapeData.get(id);
        if (data?.groupId === undefined) return;

        const group = mutable.groups.get(data.groupId);
        if (group !== undefined) {
            this.loadReactiveState(group);
        }
    }

    private loadReactiveState(group: Group): void {
        $.groupInfo = {
            ...group,
            badges: new Map(map(this.getGroupMembers(group.uuid), (m) => [m, this.getBadgeCharacters(m)])),
        };
    }

    dropState(): void {
        $.activeId = undefined;
        $.groupInfo = undefined;
    }

    // END OF ACTIVE SHAPE STUFF

    hasGroup(groupId: string): boolean {
        return readonly.groups.has(groupId);
    }

    getGroupId(id: LocalId): string | undefined {
        return readonly.shapeData.get(id)?.groupId;
    }

    getGroupSize(groupId: string): number {
        return readonly.groupMembers.get(groupId)?.size ?? 0;
    }

    addNewGroup(group: Group, sync: boolean): void {
        mutable.groups.set(group.uuid, group);
        mutable.groupMembers.set(group.uuid, new Set());
        if (sync) {
            sendCreateGroup(groupToServer(group));
        }
    }

    createNewGroupForShapes(shapes: LocalId[], keepBadges = false): void {
        const group: Group = {
            uuid: uuidv4(),
            characterSet: CharacterSet.number,
            creationOrder: "incrementing",
        };
        this.addNewGroup(group, true);
        this.addGroupMembers(
            group.uuid,
            shapes.map((s) => ({ id: s, badge: keepBadges ? this.getBadge(s) : undefined })),
            true,
        );
    }

    removeGroup(groupId: string, sync: boolean): void {
        for (const member of mutable.groupMembers.get(groupId)!) {
            mutable.shapeData.delete(member);
            propertiesSystem.setShowBadge(member, false, UI_SYNC);
        }
        if (sync) sendRemoveGroup(groupId);

        mutable.removedGroupCache.set(groupId, mutable.groups.get(groupId)!);
        mutable.groups.delete(groupId);
        mutable.groupMembers.delete(groupId);

        if ($.groupInfo?.uuid === groupId) {
            this.dropState();
        }
    }

    // members

    getGroupMembers(groupId: string): ReadonlySet<LocalId> {
        const members = readonly.groupMembers.get(groupId);
        return members ?? new Set();
    }

    addGroupMembers(groupId: string, members: { id: LocalId; badge?: number }[], sync: boolean): void {
        const newMembers: { uuid: GlobalId; badge: number }[] = [];
        for (const member of members) {
            const uuid = getGlobalId(member.id);
            if (uuid === undefined) continue;

            if (member.badge === undefined) {
                member.badge = this.generateNewBadge(groupId);
            }

            newMembers.push({ badge: member.badge, uuid });
            const memberGroupId = this.getGroupId(member.id);
            if (groupId !== memberGroupId) {
                if (memberGroupId !== undefined) {
                    mutable.groupMembers.get(memberGroupId)?.delete(member.id);
                }
                mutable.shapeData.set(member.id, { groupId, badge: member.badge });
                // todo: invalidate(true) shape
            }
            mutable.groupMembers.get(groupId)?.add(member.id);
        }

        if ($.groupInfo?.uuid === groupId) {
            // slight bit of overhead as we should only update the badges,
            // but that's the biggest part of the data anyway
            this.loadReactiveState(mutable.groups.get(groupId)!);
        }

        if (sync) {
            sendGroupJoin({
                group_id: groupId,
                members: newMembers,
            });
        }
    }

    removeGroupMember(member: LocalId, sync: boolean): void {
        const uuid = getGlobalId(member);
        const groupId = this.getGroupId(member);
        if (uuid === undefined || groupId === undefined) return;

        mutable.groupMembers.get(groupId)?.delete(member);
        mutable.shapeData.delete(member);

        propertiesSystem.setShowBadge(member, false, UI_SYNC);

        if ($.groupInfo?.uuid === groupId) {
            $.groupInfo.badges.delete(member);
        }

        if (sync) {
            sendGroupLeave([{ uuid, group_id: groupId }]);
        }
    }

    // char set

    setCharacterSet(groupId: string, characterSet: string[]): void {
        const group = mutable.groups.get(groupId);
        if (group === undefined) return;

        group.characterSet = characterSet;
        sendGroupUpdate(groupToServer(group));

        if ($.groupInfo?.uuid === groupId) {
            $.groupInfo.characterSet = characterSet;
        }
    }

    setCreationOrder(groupId: string, creationOrder: CREATION_ORDER_TYPES): void {
        const group = mutable.groups.get(groupId);
        if (group === undefined) return;

        group.creationOrder = creationOrder;
        sendGroupUpdate(groupToServer(group));

        if ($.groupInfo?.uuid === groupId) {
            $.groupInfo.creationOrder = creationOrder;
        }

        const members = this.getGroupMembers(groupId);

        const alphabet = Array.from({ length: Math.max(10, members.size * 2) }, (_, i) => i);

        let i = 0;
        for (const member of members) {
            if (creationOrder === "incrementing") {
                this.setBadge(member, i);
            } else {
                const index = Math.floor(Math.random() * alphabet.length);
                this.setBadge(member, alphabet[index]!);
                alphabet.splice(index, 1);
            }
            i += 1;
        }

        sendMemberBadgeUpdate([
            ...map(members, (m) => ({
                uuid: getGlobalId(m)!,
                badge: this.getBadge(m),
            })),
        ]);
    }

    // badge

    getBadge(id: LocalId): number {
        return readonly.shapeData.get(id)?.badge ?? 0;
    }

    setBadge(id: LocalId, badge: number): void {
        mutable.shapeData.get(id)!.badge = badge;

        if ($.groupInfo?.badges.has(id) === true) {
            $.groupInfo.badges.set(id, this.getBadgeCharacters(id));
        }
    }

    private generateNewBadge(groupId: string): number {
        const group = readonly.groups.get(groupId);
        if (group === undefined) throw new Error("Invalid groupId provided");

        const members = this.getGroupMembers(groupId);
        const badges = new Set(map(members, (m) => this.getBadge(m)));
        const membersLength = Math.max(2 * members.size + 1, 10);

        if (group.creationOrder === "incrementing") {
            return Math.max(-1, ...badges) + 1;
        } else {
            let value: number | undefined;
            while (value === undefined || badges.has(value)) {
                value = Math.floor(Math.random() * membersLength);
            }
            return value;
        }
    }

    getBadgeCharacters(shapeId: LocalId): string {
        const shapeData = readonly.shapeData.get(shapeId);
        const groupId = shapeData?.groupId;
        if (shapeData === undefined || groupId === undefined) return "0";

        const group = readonly.groups.get(groupId);

        if (group === undefined) {
            console.warn("could not fetch badge characters");
            return "0";
        }

        if (group.characterSet.join("") === CharacterSet.number.join("")) return (shapeData.badge + 1).toString();

        const csLength = group.characterSet.length;
        const message: string[] = [];
        let badge = shapeData.badge;
        while (badge >= 0) {
            const mod = badge % csLength;
            message.unshift(group.characterSet[mod]!);
            if (badge === 0) break;
            badge = (badge - mod) / csLength - 1;
        }
        return message.join("");
    }

    // server

    updateGroupFromServer(serverGroup: ApiGroup): void {
        const group = groupToClient(serverGroup);
        mutable.groups.set(group.uuid, group);

        if ($.groupInfo?.uuid === group.uuid) {
            this.loadReactiveState(group);
        }

        for (const member of this.getGroupMembers(group.uuid)) {
            getShape(member)?.layer?.invalidate(true);
        }
    }
}

export const groupSystem = new GroupSystem();
registerSystem("groups", groupSystem, true, groupState);
