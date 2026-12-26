export function isMaintenanceMode(): boolean {
  return process.env.MAINTENANCE_MODE === 'true';
}

export function getMaintenanceMessage(): string {
  return (
    process.env.MAINTENANCE_MESSAGE ||
    'System is temporarily in maintenance mode. Writes are paused.'
  );
}

