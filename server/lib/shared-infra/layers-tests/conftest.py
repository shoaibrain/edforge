import sys

# The layer directory is bundled as-is into the Lambda layer; keep test runs
# from leaving bytecode next to its sources.
sys.dont_write_bytecode = True
