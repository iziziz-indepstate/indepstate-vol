const {
  attachTapeContractAtmPrice,
  createTapeContractStore,
  startTapeContractReceiver
} = require('./receiver.cjs');
const { createTapeDumpRecorder } = require('../tape-dump-recorder/main.cjs');
const { recorderSettings, recorderConfigForUi } = require('../tape-dump-recorder/settings.cjs');

function activateTapeContractDataSource(context = {}) {
  let savedConfig = context.appConfig?.tapeDumpRecorder;
  let activeConfig;
  let settingsError;
  try {
    activeConfig = recorderSettings(savedConfig, context.tapeDumpDirectory);
  } catch (error) {
    settingsError = error.message;
    console.warn('Could not start tape dump recorder', error);
  }
  const recorder = createTapeDumpRecorder(activeConfig);
  const onTapeAccepted = (...args) => {
    try {
      recorder.record(...args);
    } catch (error) {
      console.warn('Could not buffer tape dump trade', error);
    }
  };
  const store = createTapeContractStore({ onTapeAccepted });
  const receiver = startTapeContractReceiver({ store });
  receiver.on('error', (err) => console.warn('Tape contract receiver failed', err));

  const removeHandler = context?.ipc?.handle?.('tape-contract:get-snapshot', async (_evt, params) => {
    const measure = context?.profiler?.measure;
    const loadSnapshot = () => Promise.resolve(attachTapeContractAtmPrice(store.drainSnapshot()));
    if (typeof measure === 'function') {
      return measure('tape-contract:get-snapshot', { root: params?.root }, loadSnapshot);
    }
    return loadSnapshot();
  });

  function recorderState() {
    return { ...recorderConfigForUi(savedConfig), defaultDirectory: context.tapeDumpDirectory, error: settingsError };
  }
  let saveQueue = Promise.resolve();
  const removeRecorderHandlers = [
    context.ipc?.handle?.('tape-dump-recorder:get-settings', () => recorderState()),
    context.ipc?.handle?.('tape-dump-recorder:save-settings', (_event, input) => {
      const save = saveQueue.then(async () => {
        savedConfig = await context.saveTapeDumpRecorder(input);
        recorder.configure(recorderSettings(savedConfig, context.tapeDumpDirectory));
        settingsError = undefined;
        return recorderState();
      });
      saveQueue = save.catch(() => {});
      return save;
    }),
    context.ipc?.handle?.('tape-dump-recorder:choose-directory', (event) => context.chooseTapeDumpDirectory(event))
  ];

  return () => {
    if (typeof removeHandler === 'function') removeHandler();
    for (const remove of removeRecorderHandlers) remove?.();
    receiver.close();
    return recorder.close();
  };
}

module.exports = {
  activateTapeContractDataSource
};
