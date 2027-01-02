from pydantic import BaseModel, Field


class AliyunEcsSettings(BaseModel):
    # Windows computers on Alibaba Cloud ECS. The image is baked by
    # ``providers/aliyun_ecs/bake.py``; the security group isolates its members and lets
    # nothing in: control and screen both leave through connections the computer opens.
    # The region is for new computers; an existing one stays in its own.
    CLOUD_AGENT_ALIYUN_ECS_REGION: str = "cn-hongkong"
    CLOUD_AGENT_ALIYUN_ECS_IMAGE: str = ""
    CLOUD_AGENT_ALIYUN_ECS_VSWITCH: str = ""
    CLOUD_AGENT_ALIYUN_ECS_SECURITY_GROUP: str = ""
    CLOUD_AGENT_ALIYUN_ECS_INSTANCE_TYPE: str = "ecs.g7.xlarge"
    CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_ID: str = ""
    CLOUD_AGENT_ALIYUN_ECS_ACCESS_KEY_SECRET: str = ""
    # Local development only: use this Alibaba Cloud CLI profile instead of an access key.
    CLOUD_AGENT_ALIYUN_ECS_CLI_PROFILE: str = ""
    # Hard lifetime for test computers (Alibaba deletes them itself); 0 keeps them.
    CLOUD_AGENT_ALIYUN_ECS_MAX_MINUTES: int = Field(default=0, ge=0, le=1440)
