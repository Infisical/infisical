// A masking child that can't start, for the pool's crash-loop test.
process.stderr.write("the masking child could not start\n");
process.exit(1);
