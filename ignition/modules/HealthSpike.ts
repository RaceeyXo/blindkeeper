import { buildModule } from '@nomicfoundation/hardhat-ignition/modules';

/** MockOracle at $600 and HealthSpike with an 80% liquidation threshold. */
export default buildModule('HealthSpikeModule', (m) => {
  const owner = m.getAccount(0);
  const oracle = m.contract('MockOracle', [owner, 600n * 10n ** 8n]);
  const healthSpike = m.contract('HealthSpike', [oracle, 8000]);

  return { oracle, healthSpike };
});
