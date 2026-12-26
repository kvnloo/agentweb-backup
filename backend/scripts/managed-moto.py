import os, subprocess, pathlib
from moto.server import ThreadedMotoServer
server = ThreadedMotoServer(ip_address='127.0.0.1', port=0, verbose=False)
server.start()
try:
    env = {key: os.environ[key] for key in ('HOME','PATH','TMPDIR','RUN_SYNTHETIC_HERMES') if key in os.environ}
    env.update(MANAGED_MOTO_PORT=str(server.get_host_and_port()[1]), AWS_EC2_METADATA_DISABLED='true', AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE='1')
    subprocess.run(['node_modules/.bin/jest','--runInBand','--verbose','--forceExit','--runTestsByPath','src/mcp/server/__tests__/managedDynamo.test.ts'],cwd=pathlib.Path(__file__).resolve().parents[1],env=env,check=True)
finally:
    server.stop()
