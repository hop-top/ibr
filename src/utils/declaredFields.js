/**
 * Declared extract fields (a tool YAML's `fields:` list, or `declaredFields`
 * on Operations) are put on the plan's extract step after planning. They
 * travel out-of-band: the text the planner sees is never touched.
 */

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
