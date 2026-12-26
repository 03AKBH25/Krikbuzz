console.log('[1] Script started');

let prisma;

try {
    console.log('[2] Loading Prisma module...');

    const module = await import('./src/config/prisma.js');

    console.log('[3] Prisma module loaded');
    console.log('[4] Available exports:', Object.keys(module));

    prisma = module.prisma;

    console.log('[5] Prisma instance:', !!prisma);

    console.log('[6] Executing database query...');

    const result = await Promise.race([
        prisma.$queryRaw`SELECT 1 AS ok, VERSION() AS version`,
        new Promise((_, reject) =>
            setTimeout(() => reject(new Error('Database query timed out after 15 seconds')), 15000)
        )
    ]);

    console.log('[7] Query successful!');
    console.log(result);

} catch (error) {
    console.error('[ERROR]', error);

} finally {
    console.log('[8] Cleaning up...');

    if (prisma) {
        await prisma.$disconnect();
        console.log('[9] Prisma disconnected');
    }

    console.log('[10] Script finished');
}