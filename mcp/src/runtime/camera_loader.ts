const CAMERA_PROXY_URL = new URL('./camera_proxy.js', import.meta.url).href;

export async function resolve(specifier: string, context: { parentURL?: string }, nextResolve: any) {
    const parent = typeof context?.parentURL === 'string' ? context.parentURL.toLowerCase() : '';
    const spec = typeof specifier === 'string' ? specifier.toLowerCase() : '';
    if (
        (spec === './camera.js' || spec.endsWith('/src/agent/vision/camera.js')) &&
        parent.endsWith('/src/agent/vision/vision_interpreter.js')
    ) {
        return { url: CAMERA_PROXY_URL, shortCircuit: true };
    }
    return nextResolve(specifier, context);
}
