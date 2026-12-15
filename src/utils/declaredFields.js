/**
 * Declared extract fields travel with a task as one `fields:` line next to
 * `url:` (written by `ibr tool` from the tool YAML's `fields:` list). The
 * line is read and removed here, before the planner sees the text, so the
 * planner prompt is identical for tasks that declare no fields.
 */
const FIELDS_LINE = /^fields:[ \t]*(.*)$/m;

/**
 * @param {string} text
 * @returns {{text: string, fields: string[]}} text without the line, and the names
 */
export function splitDeclaredFields(text) {
    const m = FIELDS_LINE.exec(text);
    if (!m) return { text, fields: [] };
    const fields = m[1].split(',').map((f) => f.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    const stripped = text.replace(FIELDS_LINE, '').replace(/\n{2,}/g, '\n').replace(/^\n/, '');
    return { text: stripped, fields };
}

/** The extract steps of a plan, nested bodies included. */
function extractSteps(instructions, out = []) {
    for (const i of instructions ?? []) {
        if (i?.name === 'extract') out.push(i);
        extractSteps(i?.instructions, out);
        extractSteps(i?.success_instructions, out);
        extractSteps(i?.failure_instructions, out);
    }
    return out;
}

/**
 * Put declared fields on the plan's extract step. Only a plan with exactly
 * one extract step takes them: with several, which fields belong to which
 * step is unknown and a wrong guess would fail a good extract.
 * @returns {boolean} whether the fields were applied
 */
export function applyDeclaredFields(plan, fields) {
    if (!fields?.length) return false;
    const steps = extractSteps(plan?.instructions);
    if (steps.length !== 1) return false;
    const own = steps[0].fields;
    if (Array.isArray(own) && own.length) return own.join('\n') === fields.join('\n');
    steps[0].fields = [...fields];
    return true;
}
