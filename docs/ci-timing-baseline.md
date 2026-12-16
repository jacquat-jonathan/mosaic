## CI timing and failure evidence

Run [49747395049](https://github.com/jacquat-jonathan/mosaic/actions/runs/49747395049), attempt 1, source `27b59258389be0e4e072d2bbbc8d8b3a90b678d7`.

Cache class comes only from retained log evidence; unknown is not cold. Job duration includes setup and excludes queue time. Retries shown are observed runner lines, not a flake rate.

| Job | Result | Seconds | Cache evidence | Observed test retries |
| --- | --- | ---: | --- | ---: |
| Packaged desktop smoke | success | 571.0 | warm | 0 |
| E2E Chrome (1/2) | success | 341.0 | warm | 0 |
| UI checks | success | 270.0 | warm | 0 |
| E2E Chrome (2/2) | success | 322.0 | warm | 0 |
| Rust | success | 175.0 | warm | 0 |
| E2E WebKit (1/2) | success | 656.0 | warm | 1 |
| E2E WebKit (2/2) | success | 566.0 | warm | 0 |
| UI coverage | success | 75.0 | warm | 0 |
| Required checks | success | 5.0 | unknown | 0 |
