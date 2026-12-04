require('dotenv').config();
const { app, sweepExpired } = require('./app');
const { migrate, pool } = require('./db');

(async () => {
  await migrate();
  setInterval(() => sweepExpired().catch((e) => console.error('sweep failed', e.message)), 5000).unref?.();
  const port = process.env.PORT || 3000;
  const srv = app.listen(port, () => console.log(`listening on ${port}`));
  const stop = () => srv.close(() => pool.end().then(() => process.exit(0)));
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
})().catch((e) => { console.error(e); process.exit(1); });
