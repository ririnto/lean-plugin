export const defaultLakeCheckSeconds = 240;
export const maxLakeCheckSeconds = 600;

export const readLakeCheckSeconds = () => {
  const setting = process.env.LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS;
  const seconds = Number(setting ?? defaultLakeCheckSeconds);
  if (
    setting !== undefined &&
    (!/^\d{3}$/u.test(setting) ||
      seconds < defaultLakeCheckSeconds ||
      seconds > maxLakeCheckSeconds)
  ) {
    throw new Error(
      `LEAN_PLUGIN_LAKE_CHECK_TIMEOUT_SECONDS must be a whole number of seconds from ${defaultLakeCheckSeconds} to ${maxLakeCheckSeconds}.`
    );
  }
  return seconds;
};
