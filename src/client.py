"""LLM client."""

import os
import time
import json
import httpx
import requests
from openai import OpenAI

from dotenv import load_dotenv
from src.logger import log
from src.prompts import JSON_SCHEMA
from src.utils import read_models_from_file

# Load API keys from environment variables
load_dotenv()
OPENROUTER_API_KEY = os.getenv("OPENROUTER_API_KEY")
if not OPENROUTER_API_KEY:
    raise RuntimeError("OPENROUTER_API_KEY not found in environment variables")
MODELS_FILE = "models.txt"


class LLMClient:
    """LLM client. Selects the correct API key at call time.

    Rules:
      - If the selected model is marked Expensive in models.txt, use user-provided key.
      - Otherwise, use environment key.
    """

    def __init__(
        self,
        model,
        user_openrouter_api_key=None,
    ):
        self.model = model
        self.is_expensive = self.is_expensive_model()

        self.user_openrouter_api_key = user_openrouter_api_key
        self.env_openrouter_api_key = OPENROUTER_API_KEY
        self.api_key = self.select_api_key()
        self.client = self.build_client()

    def name(self):
        return self.model

    def is_expensive_model(self):
        models = read_models_from_file(MODELS_FILE)
        for model in models:
            if model.get("id") == self.model:
                tags = model.get("tags", [])
                return "Expensive" in tags
        log.warning(f"Model {self.model} not found in models.txt")
        return True

    def select_api_key(self):
        if self.is_expensive:
            if not self.user_openrouter_api_key:
                raise ValueError(
                    "Custom API key is required for using expensive models."
                )
            return self.user_openrouter_api_key
        return self.env_openrouter_api_key

    def build_client(self):
        return OpenAI(
            base_url="https://openrouter.ai/api/v1",
            api_key=self.api_key,
            timeout=httpx.Timeout(
                connect=10,
                read=120,
                write=10,
                pool=600,
            ),
        )

    def get_openrouter_providers(self, model_to_call):
        headers = {"Authorization": f"Bearer {self.api_key}"}
        endpoints_url = f"https://openrouter.ai/api/v1/models/{model_to_call}/endpoints"
        response = requests.get(endpoints_url, headers=headers, timeout=20)
        if response.status_code == 200:
            data = response.json()
            providers = (data or {}).get("data", {}).get("endpoints", [])
            providers_with_format = [
                provider["provider_name"]
                for provider in providers
                if "response_format" in provider.get("supported_parameters", [])
            ]
            if model_to_call == "minimax/minimax-m2:free":
                providers_with_format = [
                    provider["provider_name"] for provider in providers
                ]
            log.debug(
                f"Providers supporting response_format for {model_to_call}: {providers_with_format}"
            )
            return providers_with_format
        else:
            log.warning(
                f"Failed to request providers for {model_to_call} (status {response.status_code})."
            )
            return None

    def _generation_cost(self, usage, generation_id):
        """Return USD charged by OpenRouter plus any separately billed BYOK usage."""
        cost = getattr(usage, "cost", None)
        byok = getattr(usage, "is_byok", None)
        details = getattr(usage, "cost_details", None) or {}
        upstream = details.get("upstream_inference_cost")

        incomplete = cost is None or byok is None or (byok and upstream is None)
        # Only look up incomplete streams. On the generation endpoint the
        # upstream charge is populated exclusively for BYOK requests.
        if incomplete and generation_id:
            try:
                response = requests.get(
                    "https://openrouter.ai/api/v1/generation",
                    params={"id": generation_id},
                    headers={"Authorization": f"Bearer {self.api_key}"},
                    timeout=5,
                )
                response.raise_for_status()
                data = response.json()["data"] or {}
                if data.get("total_cost") is not None:
                    cost = data["total_cost"]
                if data.get("is_byok") is not None:
                    byok = data["is_byok"]
                if data.get("upstream_inference_cost") is not None:
                    upstream = data["upstream_inference_cost"]
            except (requests.RequestException, ValueError, KeyError, TypeError):
                log.warning(f"Could not retrieve billing for {generation_id}")

        if cost is None or byok is None or (byok and upstream is None):
            log.warning(f"Incomplete billing for {self.model} ({generation_id})")
        if cost is None:
            return upstream or 0.0
        return cost + (upstream or 0.0) if byok else cost

    def chat(self, messages):
        provider_label = "OpenRouter"
        usage = generation_id = finish_reason = None
        start = time.time()
        try:
            extra_body = {"usage": {"include": True}}
            if self.model == "openai/gpt-5-high":  # high reasoning effort
                model_to_call = "openai/gpt-5"
                extra_body["reasoning"] = {"effort": "high"}
            elif self.model == "google/gemini-3.1-flash-lite-preview":
                # Keep one player ID for existing ratings and replays, use the stable API.
                model_to_call = "google/gemini-3.1-flash-lite"
            else:
                model_to_call = self.model

            if self.model in {"mistralai/mistral-5-nano", "mistralai/mistral-5-flash"}:
                extra_body["reasoning"] = {"effort": "medium"}

            providers = self.get_openrouter_providers(model_to_call)
            if providers:
                extra_body["provider"] = {"only": providers}
            else:
                log.warning(
                    f"No provider supports response_format for {model_to_call}. Proceeding without choosing a provider."
                )
            if self.model == "deepseek/deepseek-chat-v3.1":
                response_format = {"type": "json_object"}
            else:
                response_format = {"type": "json_schema", "json_schema": JSON_SCHEMA}
            log.info(f"Sending request to {model_to_call}")
            log.debug(f"Detailed prompt sent to {model_to_call}: {messages}")
            with self.client.chat.completions.create(
                model=model_to_call,
                messages=messages,
                response_format=response_format,
                extra_body=extra_body,
                stream=True,
            ) as stream:
                contents = []
                last_chunk = None
                for i, chunk in enumerate(stream):
                    last_chunk = chunk
                    generation_id = getattr(chunk, "id", None) or generation_id
                    usage = getattr(chunk, "usage", None) or usage
                    try:
                        if getattr(chunk, "provider", None):
                            provider_label = chunk.provider
                    except Exception:
                        pass
                    if i < 3 or i % 1000 == 0:
                        log.debug(f"Chunk {i}: {chunk}")
                    if chunk.choices:
                        choice = chunk.choices[0]
                        finish_reason = getattr(choice, "finish_reason", None) or finish_reason
                        contents.append(choice.delta.content or "")
                if last_chunk is not None:
                    log.debug(f"Chunk {i} (last one): {last_chunk}")
            content = "".join(contents)
            log.debug(f"Final content: {content}")
            latency = time.time() - start
            total_cost = self._generation_cost(usage, generation_id)
            if content:
                # Avoid hard failure if content isn't JSON
                move = None
                try:
                    move = json.loads(content).get("choice")
                except Exception:
                    pass
                log.info(
                    f"Received response from {self.model} via {provider_label} - Cost: ${total_cost:.6f} - Latency: {latency:.1f}s - Move: {move}"
                )
                log.debug(f"Detailed response from {self.model}: {content}")
                return {
                    "completion": content,
                    "cost": total_cost,
                    "latency": latency,
                    "provider": provider_label,
                }
            else:
                log.warning(
                    f"No content received from {self.model} via {provider_label} - "
                    f"Finish: {finish_reason} - Cost: ${total_cost:.6f} - Latency: {latency:.1f}s"
                )
                return {
                    "error": "Empty response from model.",
                    "cost": total_cost,
                    "latency": latency,
                    "provider": provider_label,
                }
        except Exception as e:
            if "401" in str(e) and not generation_id:
                raise RuntimeError(f"Authentication failed for {self.model}: {str(e)}")
            log.error(f"Error getting response from {self.model}: {e}")
            latency = time.time() - start
            return {
                "error": str(e),
                "cost": self._generation_cost(usage, generation_id),
                "latency": latency,
                "provider": provider_label,
            }
