<script setup lang="ts">
import { computed, nextTick, ref, watch, watchEffect } from "vue";

import Modal from "../../core/components/modals/Modal.vue";
import { i18n } from "../../i18n";
import type { Aura } from "../systems/auras/models";
import { playerSettingsState } from "../systems/settings/players/state";
import type { Tracker } from "../systems/trackers/models";

// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const math = () => import("mathjs");

async function evaluateExpression(expression: string): Promise<number> {
    const { evaluate } = await math();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return evaluate(expression);
}

const emit = defineEmits<{
    (e: "close", data: { solution: number }): void;
}>();
const props = defineProps<{ tracker: Tracker | Aura | null }>();

const { t } = i18n.global;

const answer = ref<Number | null>(null);
const modification = ref<Number>(0);
const originalAnswer = ref<Number | null>(null);
const answerInput = ref<HTMLInputElement | null>(null);
const modificationInput = ref<HTMLInputElement | null>(null);
const error = ref("");

const title = computed(() => {
    if (props.tracker !== null) return t("game.ui.selection.SelectionInfo.updating_NAME", { name: props.tracker.name });
    return "";
});
const question = computed(() => {
    if (props.tracker !== null)
        return t("game.ui.selection.SelectionInfo.new_value_NAME", { name: props.tracker.name });
    return "";
});

watch(
    () => props.tracker,
    async () => {
        if (props.tracker !== null) {
            answer.value = props.tracker.value;
            originalAnswer.value = props.tracker.value;
        }
        else if (props.tracker === null) {
            answer.value = null;
            originalAnswer.value = null;
        }
    },
);

watch(
    originalAnswer,
    async () => {
        console.log("originalAnswer: " + JSON.stringify(originalAnswer.value))
    }
)

function adjustAnswer(adjustment: Number): void {
    if (typeof answer.value === 'number') {
        const newAnswer = answer.value + adjustment;
        if (isNaN(newAnswer) || !isFinite(newAnswer)) {
            console.warn('adjustAnswer resulted in invalid answer value: ' + JSON.stringify(newAnswer));
        }
        else {
            answer.value = newAnswer;
        }
    }
    else {
        console.warn('adjustAnswer called with improperly initialized answer: ' + JSON.stringify(answer.value));
    }
}

function setAnswer(newAnswer): void {
    if (typeof answer.value !== 'number') {
        console.warn('setAnswer called with improperly initialized answer: ' + JSON.stringify(answer.value));
        // Set answer anyway, in case we got in a bad state somehow
    }
    if (typeof newAnswer !== 'number' || isNaN(newAnswer) || !isFinite(newAnswer)) {
        console.warn('setAnswer called with invalid : ' + JSON.stringify(newAnswer));
    }
    else {
        answer.value = newAnswer;
    }
}

function setModification(newModification): void {
    if (typeof modification.value !== 'number') {
        console.warn('setModification called with improperly initialized modification' + JSON.stringify(modification.value));
    }
    else if (typeof newModification !== 'number' || isNaN(newModification) || !isFinite(newModification)) {
        console.warn('setModification called with invalid Modification: ' + JSON.stringify(newModification));
    }
    else {
        modification.value = newModification;
    }
}

function updateNumericInput(e, callback) {
    e.target.value = e.target.value.replace(/[^012345689-]\D*/g, '');
    const asNumber = Number(e.target.value);
    if (typeof asNumber === 'number' && !isNaN(asNumber) && isFinite(asNumber)) {
        callback(asNumber);
    }
}

function reset(): void {
    answer.value = null;
    modification.value = 0;
    originalAnswer.value = null;
    error.value = "";
}

function setError(): void {
    error.value = "Expression could not be evaluated properly.";
    answer.value = originalAnswer.value;
}

async function close(force: boolean = false): Promise<void> {
    let solution = answer.value;
    if (typeof answer.value !== "number") {
        if (!force) return setError();
        else solution = originalAnswer.value;
    }

    emit("close", { solution });
    reset();
}


</script>

<template>
    <Modal :visible="props.tracker !== null" @close="close">
        <template #header="m">
            <div class="modal-header" draggable="true" @dragstart="m.dragStart" @dragend="m.dragEnd">
                {{ title }}
            </div>
        </template>
        <div class="modal-body">
            <!-- style="grid-area: " in element for ease of reading & modification -->
            <div id="question" style="grid-area: question;">{{ question }}</div>
            <div id="error" style="grid-area: error;">{{ error }}</div>
            <input type="text" ref="answerInput" inputmode="numeric" @input="(e) => updateNumericInput(e, setAnswer)" id="tracker-value-display" :value=answer style="grid-area: answer;"/>
            <div style="grid-area: maxvalue;">/{{ props.tracker?.maxvalue }}</div>
            <button type="button" @click="setAnswer(0)" style="grid-area: min;"><font-awesome-icon icon="chevron-left" /></button>
            <button type="button" @click="adjustAnswer(-5)" style="grid-area: minus-chunk;">-5</button>
            <button type="button" @click="adjustAnswer(-1)" style="grid-area: decrement;"><font-awesome-icon icon="minus" /></button>
            <button type="button" @click="adjustAnswer(1)" style="grid-area: increment;"><font-awesome-icon icon="plus" /></button>
            <button type="button" @click="adjustAnswer(5)" style="grid-area: add-chunk">+5</button>
            <button type="button" @click="setAnswer(props.tracker.maxvalue)" style="grid-area: max;"><font-awesome-icon icon="chevron-right" /></button>
            <button type="button" @click="setAnswer(originalAnswer)" style="grid-area: reset;"><font-awesome-icon icon="rotate" /></button>
            <input @input="(e) => setAnswer(Number(e.target.value))" type="range" min="0" :max=props.tracker?.maxvalue :value=answer class="slider" style="grid-area: slider" />
            <button type="button" @click="adjustAnswer(-modification)" style="grid-area: sub;"><font-awesome-icon icon="minus" /></button>
            <input type="text" ref="modificationInput" inputmode="numeric" @input="(e) => setModification(Number(e.target.value))" id="modification" :value=modification style="grid-area: mod;" />
            <button type="button" @click="adjustAnswer(modification)" style="grid-area: add;"><font-awesome-icon icon="plus" /></button>
        </div>
        <div class="modal-footer">
            <button @click="close(true)">{{ t("common.close") }}</button> <!-- I am debating removing this entirely, if we're going the auto-update value approach -->
        </div>
    </Modal>
</template>

<style scoped lang="scss">
.modal-header {
    background-color: #ff7052;
    padding: 10px;
    font-size: 20px;
    font-weight: bold;
    cursor: move;
}

.modal-body {
    padding: 10px;
    padding-bottom: 0;
    display: grid;
    grid-template-areas:
        "question question question question question question"
        "error error error error error error"
        ". answer answer maxvalue maxvalue ."
        "min minus-chunk decrement increment add-chunk max"
        ". sub mod mod add ."
        "slider slider slider slider slider slider"
        ". . reset reset . .";
    grid-template-columns: 30px 30px 30px 30px 30px 30px;
    gap: 15px 5px;
}

#question {
    margin-bottom: 20px;
}

#error {
    color: red;
    margin-bottom: 5px;
}

.modal-footer {
    padding: 10px;
    text-align: right;
}

input[type="text"]{
    text-align: center;
}
</style>
