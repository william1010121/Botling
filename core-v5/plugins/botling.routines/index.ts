type Routine = { id: string; label: string; status: 'active' | 'paused' | 'cancelled' }

function isRoutine(value: unknown): value is Routine {
  return !!value && typeof value === 'object' && Object.keys(value).length === 3 &&
    ['id', 'label', 'status'].every((key) => Object.hasOwn(value, key)) &&
    'id' in value && typeof value.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value.id) &&
    'label' in value && typeof value.label === 'string' && value.label.length <= 128 && !!value.label.trim() &&
    'status' in value && (value.status === 'active' || value.status === 'paused' || value.status === 'cancelled')
}

function list(input: unknown) {
  if (!Array.isArray(input) || input.length > 100 || !input.every(isRoutine) ||
      new Set(input.map(({ id }) => id)).size !== input.length) throw new Error('Invalid routine list')
  return input
}

function change(input: unknown) {
  if (!input || typeof input !== 'object' || Object.keys(input).length !== 2 ||
      !Object.hasOwn(input, 'routine') || !('routine' in input) || !isRoutine(input.routine) ||
      !Object.hasOwn(input, 'operation') || !('operation' in input)) throw new Error('Invalid routine change')
  const { routine, operation } = input
  if (operation !== 'pause' && operation !== 'resume' && operation !== 'cancel') throw new Error('Unknown operation')
  if (routine.status === 'cancelled' && operation !== 'cancel') throw new Error('Routine is cancelled')
  const status = operation === 'pause' ? 'paused' : operation === 'resume' ? 'active' : 'cancelled'
  return { ...routine, status }
}

export const commands = { 'routines.list': list, 'routines.change': change }
