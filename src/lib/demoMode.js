export const IS_DEMO_MODE = import.meta.env.VITE_DEMO_MODE === 'true';
export const IS_PUBLIC_SHOWCASE = IS_DEMO_MODE && import.meta.env.VITE_PUBLIC_SHOWCASE === 'true';
