# Model trial, 2026-12-16

One prompt (a $180 return on day 13 with an $8 label fee; reply as JSON), sent once to each
candidate on the NVIDIA API at temperature 0, all at the same time. Times are wall-clock.

| Model | ms | HTTP | Output | Chosen for |
|---|---|---|---|---|
| nvidia/nemotron-3-ultra-550b-a55b | 3821 | 200 | {"refund": 172} | analyst, builder |
| nvidia/nemotron-3.5-lightning-30b-a3b | 3899 | 200 | {"refund": 172} | reader |
| qwen/qwen4-35b-a3b | 4182 | 200 | content null (400 tokens spent) | not used |
| nvidia/nemotron-3.5-super-vl-120b-a12b | 4534 | 200 | {"refund": 172} | examiner |
| moonshotai/kimi-k3.1-pro | 16059 | 503 | queue limit reached | not used |
| stepfun-ai/step-5-preview | 37369 | 200 | {"refund":172} | not used (slow) |
| z-ai/glm-5.3-flash | 73249 | 200 | {"refund": 172} | not used (slow) |
| minimaxai/minimax-m3.1-flash | 120019 | - | timed out | not used |

Reason: the examiner must be a different model from the builder; the reader runs on every
ticket, so it is the smallest model that answered correctly. One trial is a small sample.
