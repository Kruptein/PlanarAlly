<script setup lang="ts">
import { computed, ref, watch } from "vue";

import Modal from "../../core/components/modals/Modal.vue";
import { i18n } from "../../i18n";
import type { Aura } from "../systems/auras/models";
import type { Tracker } from "../systems/trackers/models";

const emit = defineEmits<{
    (e: "close", data: { solution: number }): void;
}>();
const props = defineProps<{ tracker: Tracker | Aura | null }>();

const { t } = i18n.global;

const answer = ref<number | null>(null);
const modification = ref<number>(0);
const originalAnswer = ref<number | null>(null);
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
const tracker = computed(() => {
    return props.tracker as Tracker;
});

watch(
    () => props.tracker,
    () => {
        if (props.tracker !== null) {
            answer.value = props.tracker.value;
            originalAnswer.value = props.tracker.value;
        } else if (props.tracker === null) {
            answer.value = null;
            originalAnswer.value = null;
        }
    },
);
function adjustAnswer(adjustment: number): void {
    if (typeof answer.value === "number") {
        const newAnswer: number = answer.value + adjustment;
        if (Number.isNaN(newAnswer) || !Number.isFinite(newAnswer)) {
            console.warn("adjustAnswer resulted in invalid answer value: " + JSON.stringify(newAnswer));
        } else {
            answer.value = newAnswer;
        }
    } else {
        console.warn("adjustAnswer called with improperly initialized answer: " + JSON.stringify(answer.value));
    }
}

function setAnswer(newAnswerOrNull: number | null): void {
    if (newAnswerOrNull === null) return;
    const newAnswer: number = newAnswerOrNull as number;
    if (typeof answer.value !== "number") {
        console.warn("setAnswer called with improperly initialized answer: " + JSON.stringify(answer.value));
        // Set answer anyway, in case we got in a bad state somehow
    }
    if (typeof newAnswer !== "number" || Number.isNaN(newAnswer) || !Number.isFinite(newAnswer)) {
        console.warn("setAnswer called with invalid : " + JSON.stringify(newAnswer));
    } else {
        answer.value = newAnswer;
    }
}

function setModification(newModification: number): void {
    if (typeof modification.value !== "number") {
        console.warn(
            "setModification called with improperly initialized modification" + JSON.stringify(modification.value),
        );
    } else if (typeof newModification !== "number" || isNaN(newModification) || !Number.isFinite(newModification)) {
        console.warn("setModification called with invalid Modification: " + JSON.stringify(newModification));
    } else {
        modification.value = newModification;
    }
}

function updateNumericInput(e: Event, callback: (arg0: number) => void): void {
    if (e.target === null) return;
    const target: HTMLInputElement = e.target as HTMLInputElement;
    target.value = target.value.replace(/[^012345689-]\D*/g, "");
    const asNumber = Number(target.value);
    if (typeof asNumber === "number" && !isNaN(asNumber) && Number.isFinite(asNumber)) {
        callback(asNumber);
    }
}

function updateSliderInput(e: Event, callback: (arg0: number) => void): void {
    if (e.target === null) return;
    const target: HTMLInputElement = e.target as HTMLInputElement;
    callback(Number(target.value));
}

function reset(): void {
    answer.value = null;
    modification.value = 0;
    originalAnswer.value = null;
    error.value = "";
}

function setError(): void {
    error.value = "Expression could not be evaluated properly.";
    answer.value = originalAnswer.value === null ? 0 : originalAnswer.value;
}

function close(force: boolean = false): void {
    let solution: number = originalAnswer.value === null ? 0 : (originalAnswer.value as number);
    if (answer.value === null) {
        setError();
        if (!force) return;
    }

    if (typeof answer.value === "number") {
        solution = answer.value;
    }

    emit("close", { solution: solution });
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
            <div id="question" style="grid-area: question">{{ question }}</div>
            <div id="error" style="grid-area: error">{{ error }}</div>
            <input
                type="text"
                inputmode="numeric"
                @input="(e) => updateNumericInput(e, setAnswer)"
                id="tracker-value-display"
                :value="answer"
                style="grid-area: answer"
            />
            <div style="grid-area: maxvalue">/{{ tracker?.maxvalue }}</div>
            <button type="button" @click="setAnswer(0)" style="grid-area: min">
                <font-awesome-icon icon="chevron-left" />
            </button>
            <button type="button" @click="adjustAnswer(-5)" style="grid-area: minus-chunk">-5</button>
            <button type="button" @click="adjustAnswer(-1)" style="grid-area: decrement">
                <font-awesome-icon icon="minus" />
            </button>
            <button type="button" @click="adjustAnswer(1)" style="grid-area: increment">
                <font-awesome-icon icon="plus" />
            </button>
            <button type="button" @click="adjustAnswer(5)" style="grid-area: add-chunk">+5</button>
            <button type="button" @click="setAnswer(tracker?.maxvalue)" style="grid-area: max">
                <font-awesome-icon icon="chevron-right" />
            </button>
            <button type="button" @click="setAnswer(originalAnswer)" style="grid-area: reset">
                <font-awesome-icon icon="rotate" />
            </button>
            <input
                @input="(e) => updateSliderInput(e, setAnswer)"
                type="range"
                min="0"
                :max="tracker?.maxvalue"
                :value="answer"
                class="slider"
                style="grid-area: slider"
            />
            <button type="button" @click="adjustAnswer(-modification)" style="grid-area: sub">
                <font-awesome-icon icon="minus" />
            </button>
            <input
                type="text"
                inputmode="numeric"
                @input="(e) => updateNumericInput(e, setModification)"
                id="modification"
                :value="modification"
                style="grid-area: mod"
            />
            <button type="button" @click="adjustAnswer(modification)" style="grid-area: add">
                <font-awesome-icon icon="plus" />
            </button>
        </div>
        <div class="modal-footer">
            <button @click="close(true)">{{ t("common.close") }}</button>
            <!-- I am debating removing this entirely, if we're going the auto-update value approach -->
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

#error {
    color: red;
    margin-bottom: 5px;
}

.modal-footer {
    padding: 10px;
    text-align: right;
}

input[type="text"] {
    text-align: center;
}
</style>
